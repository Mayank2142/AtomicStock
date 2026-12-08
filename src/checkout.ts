import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { object, parseCart, type Cart } from './cart.js';
import { transaction } from './db.js';
import {
  admissionWaitMs, admitKey, backoff, completeKey, databaseUnavailable, errorCode, fingerprint, inFlightWaitMs, KeyLocked,
  parseKey, readReplay, response, retryResponse, send, type StoredResponse,
} from './idempotency.js';
import { changeStock, claimReservation, createHold, heldSlices, StockChanged } from './inventory.js';
import { uuid, type Money, type PaymentClient, type PaymentObservation } from './payment.js';

const operation = 'checkout';
const active = ['PAYMENT_PENDING', 'PAYMENT_UNKNOWN', 'VOID_PENDING'] as const;
const leaseMs = 30_000;
const reconciliationMs = 120_000;

type Active = typeof active[number];
type Terminal = 'CONFIRMED' | 'PAYMENT_DECLINED' | 'FAILED_VOIDED';
type Input = { reservationId: string } | { cart: Cart };

interface OwnedOrder extends Money {
  id: string;
  reservation_id: string;
  idempotency_key: string;
  status: Active;
  lease_version: number;
  lease_owner: string;
  attempts: number;
  deadline_reached: boolean;
}

function checkoutInput(body: unknown): Input | undefined {
  const data = object(body);
  if (!data || ('reservationId' in data) === ('cart' in data)) return;
  if ('reservationId' in data) {
    const reservationId = uuid(data.reservationId);
    if (reservationId) return { reservationId };
    return;
  }
  const cart = parseCart(data.cart);
  if (cart) return { cart };
}

async function admitOrder(
  client: PoolClient, input: Input, key: string, owner: string, exhausted: boolean,
): Promise<{ result: StoredResponse } | { order: OwnedOrder }> {
  const acquired = 'reservationId' in input ? await claimReservation(client, input.reservationId)
    : await createHold(client, input.cart, 300_000, 'CONFIRMING', exhausted);
  if ('result' in acquired) return acquired;
  const { hold } = acquired;
  const id = randomUUID();
  await client.query(`
    WITH times AS (SELECT clock_timestamp() AS now)
    INSERT INTO orders (
      id, reservation_id, idempotency_key, status, lease_owner, lease_expires_at, next_attempt_at, reconcile_by
    )
    SELECT $1, $2, $3, 'PAYMENT_PENDING', $4, now + $5::integer * interval '1 millisecond',
      now + $5::integer * interval '1 millisecond', now + $6::integer * interval '1 millisecond'
    FROM times
  `, [id, hold.id, key, owner, leaseMs, reconciliationMs]);
  return { order: {
    id, reservation_id: hold.id, idempotency_key: key, status: 'PAYMENT_PENDING',
    lease_owner: owner, lease_version: 1, attempts: 0, deadline_reached: false,
    amount: hold.amount, currency: hold.currency,
  } };
}

async function fenced(
  pool: Pool, order: OwnedOrder, apply: (client: PoolClient) => Promise<void>,
): Promise<boolean> {
  return transaction(pool, async (client) => {
    await client.query("SET LOCAL lock_timeout = '500ms'");
    await client.query("SET LOCAL statement_timeout = '3s'");
    await client.query('SELECT id FROM orders WHERE id = $1 FOR UPDATE', [order.id]);
    const current = await client.query(`
      SELECT 1 FROM orders WHERE id = $1 AND status = $2 AND lease_owner = $3
        AND lease_version = $4 AND lease_expires_at > clock_timestamp()
    `, [order.id, order.status, order.lease_owner, order.lease_version]);
    if (!current.rowCount) return false;
    await apply(client);
    return true;
  });
}

async function settle(pool: Pool, order: OwnedOrder, state: Terminal) {
  return fenced(pool, order, async (client) => {
    const locked = await client.query("SELECT 1 FROM reservations WHERE id = $1 AND status = 'CONFIRMING' FOR UPDATE",
      [order.reservation_id]);
    if (!locked.rowCount) throw new Error('Checkout reservation is not confirming');
    const confirmed = state === 'CONFIRMED';
    const slices = await heldSlices(client, [order.reservation_id]);
    await changeStock(client, slices, confirmed ? 'sell' : 'release');
    if (confirmed) {
      await client.query(`
        INSERT INTO shipments (order_id, node_id)
        SELECT $1, node_id FROM reservation_lines WHERE reservation_id = $2 GROUP BY node_id
      `, [order.id, order.reservation_id]);
      await client.query(`
        INSERT INTO shipment_lines (order_id, node_id, sku_id, qty)
        SELECT $1, node_id, sku_id, qty FROM reservation_lines WHERE reservation_id = $2
      `, [order.id, order.reservation_id]);
    }
    await client.query('UPDATE reservations SET status = $2 WHERE id = $1',
      [order.reservation_id, confirmed ? 'CONFIRMED' : 'RELEASED']);
    await client.query(`
      UPDATE orders SET status = $2, settled_by = lease_owner, lease_owner = NULL,
        lease_expires_at = NULL, next_attempt_at = NULL WHERE id = $1
    `, [order.id, state]);
    await completeKey(client, operation, order.idempotency_key, response(
      confirmed ? 201 : state === 'PAYMENT_DECLINED' ? 402 : 503,
      { orderId: order.id, status: state },
    ));
  });
}

function matches(order: OwnedOrder, value: PaymentObservation | undefined): value is PaymentObservation {
  return !!value && value.paymentId === order.id
    && value.amount === order.amount && value.currency === order.currency;
}

async function defer(pool: Pool, order: OwnedOrder) {
  const status = order.status === 'VOID_PENDING' ? 'VOID_PENDING' : 'PAYMENT_UNKNOWN';
  const delayMs = Math.min(15_000, 1_000 * 2 ** Math.min(order.attempts, 4));
  return fenced(pool, order, async (client) => {
    await client.query(`
      UPDATE orders SET status = $2, lease_owner = NULL, lease_expires_at = NULL,
        next_attempt_at = clock_timestamp() + $3::integer * interval '1 millisecond', attempts = attempts + 1
      WHERE id = $1
    `, [order.id, status, delayMs]);
    await completeKey(client, operation, order.idempotency_key,
      response(202, { orderId: order.id, status: 'PAYMENT_UNKNOWN' }));
  });
}

export interface CheckoutOptions {
  owner: string;
  payment: PaymentClient;
  afterDebit?: (id: string, key: string) => Promise<void>;
  afterVoid?: (id: string) => Promise<void>;
}

async function ownRequest(pool: Pool, order: OwnedOrder, options: CheckoutOptions) {
  const observation = await options.payment.charge(order.id, order);
  if (matches(order, observation) && observation.status === 'CHARGED') {
    await options.afterDebit?.(order.id, order.idempotency_key);
    await settle(pool, order, 'CONFIRMED');
  } else if (matches(order, observation) && observation.status === 'DECLINED') {
    await settle(pool, order, 'PAYMENT_DECLINED');
  } else {
    await defer(pool, order);
  }
}

async function checkout(
  pool: Pool, input: Input, key: string, options: CheckoutOptions, waiting: () => boolean,
): Promise<StoredResponse> {
  const hash = fingerprint(input);
  const startedAt = performance.now();
  const inFlightDeadline = startedAt + inFlightWaitMs;
  let deadline = startedAt + admissionWaitMs;
  let changed = 0;
  let admitted = false;
  while (waiting() && performance.now() < deadline) {
    const stored = await readReplay(pool, operation, key, hash);
    if (stored && stored !== 'waiting') return stored;
    if (stored === 'waiting') deadline = inFlightDeadline;
    if (!stored && !admitted) {
      let outcome;
      try {
        outcome = await transaction(pool, async (client) => {
          if (!await admitKey(client, operation, key, hash)) return;
          const result = await admitOrder(client, input, key, options.owner, changed >= 4);
          if ('result' in result) await completeKey(client, operation, key, result.result);
          return result;
        });
      } catch (error) {
        const code = errorCode(error);
        if (error instanceof StockChanged || code === '55P03' || code === '40P01' || code === '40001') changed++;
        else if (error instanceof KeyLocked) deadline = inFlightDeadline;
        else throw error;
      }
      if (outcome && 'result' in outcome) return outcome.result;
      if (outcome && 'order' in outcome) {
        admitted = true;
        deadline = inFlightDeadline;
        await ownRequest(pool, outcome.order, options);
        continue;
      }
    }
    await backoff(deadline === inFlightDeadline ? 100 : 25);
  }
  return retryResponse;
}

export function checkoutApi(app: FastifyInstance, pool: Pool, options: CheckoutOptions): void {
  app.post('/checkout', async (request, reply) => {
    const key = parseKey(request.headers['idempotency-key']);
    const input = checkoutInput(request.body);
    if (!key) return send(reply, response(400, { code: 'INVALID_IDEMPOTENCY_KEY' }));
    if (!input) return send(reply, response(400, { code: 'INVALID_CHECKOUT' }));
    try {
      const result = await checkout(pool, input, key, options, () => !reply.raw.destroyed);
      return send(reply, result);
    } catch (error) {
      if (!databaseUnavailable(error) && !['55P03', '40P01', '40001'].includes(errorCode(error) ?? '')) throw error;
      request.log.warn({ err: error }, 'checkout outcome requires a retry');
      return send(reply, retryResponse);
    }
  });

  app.get<{ Params: { orderId: string } }>('/orders/:orderId', async (request, reply) => {
    const id = uuid(request.params.orderId);
    if (!id) return reply.code(404).send({ code: 'ORDER_NOT_FOUND' });
    const { rows: [row] } = await pool.query(`
      SELECT o.id AS "orderId", o.status, o.settled_by AS "settledBy", r.amount, r.currency,
        coalesce((
          SELECT jsonb_agg(jsonb_build_object('nodeId', s.node_id, 'lines', (
            SELECT jsonb_agg(jsonb_build_object('skuId', l.sku_id, 'qty', l.qty) ORDER BY l.sku_id)
            FROM shipment_lines l WHERE l.order_id = s.order_id AND l.node_id = s.node_id
          )) ORDER BY s.node_id)
          FROM shipments s WHERE s.order_id = o.id
        ), '[]'::jsonb) AS shipments
      FROM orders o JOIN reservations r ON r.id = o.reservation_id WHERE o.id = $1
    `, [id]);
    return row ?? reply.code(404).send({ code: 'ORDER_NOT_FOUND' });
  });

  app.get<{ Params: { orderId: string } }>('/orders/:orderId/allocation-explanation', async (request, reply) => {
    const id = uuid(request.params.orderId);
    if (!id) return reply.code(404).send({ code: 'ORDER_NOT_FOUND' });
    const { rows: [row] } = await pool.query<{ status: string; allocation: Record<string, unknown> }>(`
      SELECT o.status, r.allocation FROM orders o
      JOIN reservations r ON r.id = o.reservation_id WHERE o.id = $1
    `, [id]);
    if (!row) return reply.code(404).send({ code: 'ORDER_NOT_FOUND' });
    if (row.status !== 'CONFIRMED') return reply.code(409).send({ code: 'ALLOCATION_UNAVAILABLE' });
    return {
      orderId: id,
      objective: ['shipment-count', 'total-distance', 'node-id'],
      allocation: { strategy: 'nearest-node-per-line', optimal: false, ...row.allocation },
    };
  });
}

async function claimDue(pool: Pool, owner: string): Promise<OwnedOrder[]> {
  return transaction(pool, async (client) => {
    const { rows } = await client.query<{ id: string }>(`
      SELECT id FROM orders WHERE status = ANY($1::text[]) AND next_attempt_at <= clock_timestamp()
        AND (lease_expires_at IS NULL OR lease_expires_at <= clock_timestamp())
      ORDER BY next_attempt_at, id LIMIT 8 FOR UPDATE SKIP LOCKED
    `, [active]);
    if (!rows.length) return [];
    const assigned = await client.query<OwnedOrder>(`
      WITH deadline AS (SELECT clock_timestamp() + $3::integer * interval '1 millisecond' AS expires),
      claimed AS (
        UPDATE orders SET lease_owner = $2, lease_version = lease_version + 1,
          lease_expires_at = deadline.expires, next_attempt_at = deadline.expires
        FROM deadline WHERE id = ANY($1::uuid[]) RETURNING orders.*
      )
      SELECT claimed.*, r.amount, r.currency, claimed.reconcile_by <= clock_timestamp() AS deadline_reached
      FROM claimed JOIN reservations r ON r.id = claimed.reservation_id
    `, [rows.map((row) => row.id), owner, leaseMs]);
    return assigned.rows;
  });
}

async function resolve(pool: Pool, order: OwnedOrder, options: CheckoutOptions) {
  const { payment } = options;
  if (order.status !== 'VOID_PENDING') {
    const observation = await payment.lookup(order.id);
    if (matches(order, observation)) {
      if (observation.status === 'CHARGED') return settle(pool, order, 'CONFIRMED');
      if (observation.status === 'DECLINED') return settle(pool, order, 'PAYMENT_DECLINED');
    }
    if (!order.deadline_reached && observation?.status !== 'NOT_FOUND'
      && !(matches(order, observation) && ['VOIDED', 'NOT_CHARGED'].includes(observation.status))) {
      return defer(pool, order);
    }
    const decided = await fenced(pool, order, async (client) => {
      await client.query("UPDATE orders SET status = 'VOID_PENDING' WHERE id = $1", [order.id]);
    });
    if (!decided) return false;
    order = { ...order, status: 'VOID_PENDING' };
  }

  const observation = await payment.void(order.id, order);
  if (matches(order, observation) && observation.status === 'VOIDED') {
    await options.afterVoid?.(order.id);
    return settle(pool, order, 'FAILED_VOIDED');
  }
  return defer(pool, order);
}

export function startCheckoutWorker(
  app: FastifyInstance, pool: Pool, options: CheckoutOptions, intervalMs = 1_000,
) {
  let activePass: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (activePass) return;
    activePass = claimDue(pool, options.owner).then(async (claimed) => {
      await Promise.all(claimed.map((order) => resolve(pool, order, options).catch((error: unknown) => {
        app.log.error({ err: error, orderId: order.id }, 'checkout reconciliation failed');
      })));
    }).catch((error: unknown) => app.log.error({ err: error }, 'checkout claim failed'))
      .finally(() => { activePass = undefined; });
  }, intervalMs);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await activePass;
  };
}
