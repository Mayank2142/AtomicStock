import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { settledViolations, snapshotViolations } from '../harness/check.js';
import { mockPayment, type MockOutcome } from '../harness/payment/service.js';
import { checkoutApi, startCheckoutWorker } from '../backend/src/checkout.js';
import { connect } from '../backend/src/db.js';
import { service } from '../backend/src/http.js';
import { admissionWaitMs } from '../backend/src/idempotency.js';
import { migrate } from '../backend/src/migrate.js';
import { paymentClient, type PaymentClient } from '../backend/src/payment.js';
import { reservationApi } from '../backend/src/reservations.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const runId = randomBytes(6).toString('hex');
const appSchema = `checkout_test_${runId}`;
const paymentSchema = `payment_test_${runId}`;
const cart = { lines: [{ skuId: 'A', qty: 1 }], destination: { lat: 0, lon: 0 } };

function makePool(schema: string) {
  const url = new URL(databaseUrl!);
  url.searchParams.set('options', `-csearch_path=${schema}`);
  return connect(url.href, 8);
}

describe.runIf(Boolean(databaseUrl))('checkout against PostgreSQL and a real payment HTTP service', () => {
  let admin: Pool;
  let first: Pool;
  let second: Pool;
  let ledger: Pool;
  let paymentApp: FastifyInstance;
  let app1: FastifyInstance;
  let app2: FastifyInstance;
  let payment: PaymentClient;
  let scenario: MockOutcome;
  let pause: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    admin = connect(databaseUrl, 2);
    await admin.query(`CREATE SCHEMA ${appSchema}; CREATE SCHEMA ${paymentSchema}`);
    first = makePool(appSchema);
    second = makePool(appSchema);
    ledger = makePool(paymentSchema);
    await migrate(first);
    await migrate(ledger, 'database/payment-migrations');
    paymentApp = mockPayment(ledger, 'testing-payment', () => scenario, 1_200);
    payment = paymentClient(await paymentApp.listen({ host: '127.0.0.1', port: 0 }), 700);
    app1 = service('test-1', async () => true);
    app2 = service('test-2', async () => true);
    checkoutApi(app1, first, { owner: 'test-1', payment, afterDebit: async () => pause?.() });
    checkoutApi(app2, second, { owner: 'test-2', payment });
    reservationApi(app1, first);
  });

  beforeEach(async () => {
    scenario = 'charge';
    pause = undefined;
    await first.query(`
      TRUNCATE shipment_lines, shipments, orders, idempotency_keys, reservation_lines, reservations,
        stock, skus, fulfilment_nodes;
      INSERT INTO skus VALUES ('A', 375);
      INSERT INTO fulfilment_nodes VALUES ('N', 0, 0);
      INSERT INTO stock (sku_id, node_id, initial, safety_stock, available) VALUES ('A', 'N', 1, 0, 1);
    `);
    await ledger.query('TRUNCATE ledger, payments');
  });

  afterAll(async () => {
    await Promise.all([app1?.close(), app2?.close(), paymentApp?.close()]);
    await Promise.all([first?.end(), second?.end(), ledger?.end()]);
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS ${appSchema}, ${paymentSchema} CASCADE`);
      await admin.end();
    }
  });

  function post(app: FastifyInstance, key: string, payload: object = { cart }) {
    return app.inject({ method: 'POST', url: '/checkout', payload, headers: { 'idempotency-key': key } });
  }

  async function state(id: string) {
    return (await app2.inject({ method: 'GET', url: `/orders/${id}` })).json<{
      status: string; settledBy: string; shipments: unknown[];
    }>();
  }

  async function counters() {
    const { rows: [row] } = await first.query('SELECT available, reserved, sold FROM stock');
    return row;
  }

  async function debits() {
    const { rows: [row] } = await ledger.query<{ total: number }>(
      "SELECT count(*)::integer AS total FROM ledger WHERE kind = 'DEBIT'",
    );
    return row.total;
  }

  it('confirms only one of two last-unit checkouts and replays the winning bytes', async () => {
    const results = await Promise.all([post(app1, 'first'), post(app2, 'second')]);
    expect(results.map((result) => result.statusCode).sort()).toEqual([201, 409]);
    const winner = results[0].statusCode === 201 ? 0 : 1;
    const id = results[winner].json<{ orderId: string }>().orderId;
    expect(await state(id)).toMatchObject({ amount: 375, currency: 'INR' });
    expect((await state(id)).shipments).toEqual([{ nodeId: 'N', lines: [{ skuId: 'A', qty: 1 }] }]);
    const explanation = await app2.inject({ method: 'GET', url: `/orders/${id}/allocation-explanation` });
    expect(explanation.statusCode).toBe(200);
    expect(explanation.json()).toMatchObject({
      orderId: id, allocation: { nodeIds: ['N'], slices: [{ nodeId: 'N', skuId: 'A', qty: 1 }] },
    });
    expect((await post(app2, winner === 0 ? 'first' : 'second')).rawPayload).toEqual(results[winner].rawPayload);
    expect(await counters()).toEqual({ available: 0, reserved: 0, sold: 1 });
    expect(await debits()).toBe(1);
    expect((await ledger.query("SELECT amount, currency FROM ledger WHERE kind = 'DEBIT'")).rows)
      .toEqual([{ amount: 375, currency: 'INR' }]);
  });

  it('lets only one checkout key consume an existing hold across replicas', async () => {
    const held = await app1.inject({ method: 'POST', url: '/reservations', headers: { 'idempotency-key': 'hold' }, payload: { cart } });
    expect(held.statusCode).toBe(201);
    const payload = { reservationId: held.json<{ reservationId: string }>().reservationId };
    const replies = await Promise.all([post(app1, 'claim-one', payload), post(app2, 'claim-two', payload)]);
    expect(replies.map((reply) => reply.statusCode).sort()).toEqual([201, 409]);
    expect(replies.find((reply) => reply.statusCode === 409)?.json()).toEqual({ code: 'RESERVATION_UNAVAILABLE' });
    expect(await debits()).toBe(1);
    expect(await settledViolations(first, ledger)).toEqual([]);
  });

  it('checks out a legacy hold using its frozen amount and currency', async () => {
    const held = await app1.inject({
      method: 'POST', url: '/reservations', headers: { 'idempotency-key': 'legacy-hold' }, payload: { cart },
    });
    expect(held.statusCode).toBe(201);
    expect(held.json()).toMatchObject({ amount: 375, currency: 'INR' });
    const { reservationId } = held.json<{ reservationId: string }>();
    await first.query("UPDATE reservations SET amount = 775, currency = 'USD' WHERE id = $1", [reservationId]);

    const result = await post(app2, 'legacy-checkout', { reservationId });
    expect(result.statusCode).toBe(201);
    expect(await state(result.json<{ orderId: string }>().orderId)).toMatchObject({ amount: 775, currency: 'USD' });
    expect((await ledger.query("SELECT amount, currency FROM ledger WHERE kind = 'DEBIT'")).rows)
      .toEqual([{ amount: 775, currency: 'USD' }]);
  });

  it('releases an existing reservation on decline and never creates a shipment', async () => {
    scenario = 'decline';
    const held = await app1.inject({
      method: 'POST', url: '/reservations', headers: { 'idempotency-key': 'hold' }, payload: { cart },
    });
    expect(held.statusCode).toBe(201);
    const payload = { reservationId: held.json<{ reservationId: string }>().reservationId };
    const result = await post(app2, 'decline', payload);
    expect(result.statusCode).toBe(402);
    expect((await state(result.json<{ orderId: string }>().orderId)).shipments).toEqual([]);
    expect(await counters()).toEqual({ available: 1, reserved: 0, sold: 0 });
    expect(await debits()).toBe(0);
  });

  it('runs one same-key operation even with concurrent requests through both replicas', async () => {
    const responses = await Promise.all(Array.from({ length: 24 }, (_, i) => post(i % 2 ? app1 : app2, 'same-key')));
    expect(new Set(responses.map((result) => result.statusCode))).toEqual(new Set([201]));
    expect(new Set(responses.map((result) => result.body)).size).toBe(1);
    expect(await debits()).toBe(1);
  });

  it('replays a slow in-flight checkout after the fresh-admission budget expires', async () => {
    let holdReached!: () => void;
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => { holdReached = resolve; });
    const release = new Promise<void>((resolve) => { resume = resolve; });
    pause = async () => { holdReached(); await release; };
    const original = post(app1, 'slow-replay');
    let duplicate: ReturnType<typeof post> | undefined;
    try {
      await Promise.race([paused, setTimeout(2_000).then(() => { throw new Error('Charge did not reach the failpoint'); })]);
      duplicate = post(app2, 'slow-replay');
      await setTimeout(admissionWaitMs + 500);
      resume();
      const [firstResult, replay] = await Promise.all([original, duplicate]);
      expect(firstResult.statusCode).toBe(201);
      expect(replay.statusCode).toBe(201);
      expect(replay.rawPayload).toEqual(firstResult.rawPayload);
      expect(await debits()).toBe(1);
      expect(await counters()).toEqual({ available: 0, reserved: 0, sold: 1 });
    } finally {
      resume();
      await Promise.all([original, duplicate]);
    }
  }, 15_000);

  it.each([
    ['timeout-debit', 'CONFIRMED', { available: 0, reserved: 0, sold: 1 }],
    ['timeout-empty', 'FAILED_VOIDED', { available: 1, reserved: 0, sold: 0 }],
  ] as const)('reconciles %s and preserves the original 202', async (outcome, status, expected) => {
    scenario = outcome;
    const stop = startCheckoutWorker(app2, second, { owner: 'test-2', payment }, 25);
    try {
      const result = await post(app1, 'unknown');
      expect(result.statusCode).toBe(202);
      const { orderId } = result.json<{ orderId: string }>();
      expect(await counters()).toEqual({ available: 0, reserved: 1, sold: 0 });
      await expect.poll(async () => (await state(orderId)).status, { timeout: 4_000 }).toBe(status);
      const replay = await post(app2, 'unknown');
      expect(replay.statusCode).toBe(202);
      expect(replay.rawPayload).toEqual(result.rawPayload);
      expect(await counters()).toEqual(expected);
    } finally {
      await stop();
    }
  });

  it('rejects takeover while leased and returns the survivor result to the stale HTTP owner', async () => {
    let resume!: () => void;
    let mark!: () => void;
    const paused = new Promise<void>((resolve) => { mark = resolve; });
    const release = new Promise<void>((resolve) => { resume = resolve; });
    pause = async () => { mark(); await release; };
    const original = post(app1, 'owner-paused');
    const stop = startCheckoutWorker(app2, second, { owner: 'test-2', payment }, 25);
    try {
      await Promise.race([paused, setTimeout(2_000).then(() => { throw new Error('Charge never reached the failpoint'); })]);
      const { rows: [order] } = await first.query<{ id: string }>('SELECT id FROM orders');
      await setTimeout(150);
      const pending = await state(order.id);
      expect(pending.status).toBe('PAYMENT_PENDING');
      await first.query(`
        UPDATE orders SET next_attempt_at = clock_timestamp(), lease_expires_at = clock_timestamp()
      `);
      await expect.poll(async () => (await state(order.id)).settledBy).toBe('test-2');
      resume();
      const result = await original;
      expect(result.statusCode).toBe(201);
      expect((await post(app2, 'owner-paused')).rawPayload).toEqual(result.rawPayload);
      expect(await debits()).toBe(1);
    } finally {
      resume();
      await Promise.all([stop(), original]);
    }
  });

  it('prevents a delayed debit after the provider commits a void tombstone', async () => {
    scenario = 'delay-debit';
    const id = randomUUID();
    const money = { amount: 375, currency: 'USD' };
    const delayed = payment.charge(id, money);
    expect((await payment.void(id, money))?.status).toBe('VOIDED');
    await delayed;
    await setTimeout(750);
    expect((await payment.lookup(id))?.status).toBe('VOIDED');
    expect(await debits()).toBe(0);
  });

  it('repeats a durable void after lease takeover and releases stock exactly once', async () => {
    scenario = 'timeout-empty';
    const result = await post(app1, 'void-pause');
    expect(result.statusCode).toBe(202);
    const id = result.json<{ orderId: string }>().orderId;
    let resume!: () => void;
    let report!: () => void;
    const paused = new Promise<void>((resolve) => { report = resolve; });
    const released = new Promise<void>((resolve) => { resume = resolve; });
    const stop1 = startCheckoutWorker(app1, first, {
      owner: 'test-1', payment, afterVoid: async () => { report(); await released; },
    }, 25);
    let stop2: (() => Promise<void>) | undefined;
    try {
      await Promise.race([paused, setTimeout(3_000).then(() => { throw new Error('Void did not reach its failpoint'); })]);
      expect((await payment.lookup(id))?.status).toBe('VOIDED');
      expect((await state(id)).status).toBe('VOID_PENDING');
      expect(await counters()).toEqual({ available: 0, reserved: 1, sold: 0 });
      await first.query('UPDATE orders SET next_attempt_at = clock_timestamp(), lease_expires_at = clock_timestamp()');
      stop2 = startCheckoutWorker(app2, second, { owner: 'test-2', payment }, 25);
      await expect.poll(async () => (await state(id)).status).toBe('FAILED_VOIDED');
    } finally {
      resume();
      await Promise.all([stop1(), stop2?.()]);
    }
    expect((await state(id)).settledBy).toBe('test-2');
    expect(await counters()).toEqual({ available: 1, reserved: 0, sold: 0 });
    expect((await post(app2, 'void-pause')).rawPayload).toEqual(result.rawPayload);
  }, 8_000);

  it('keeps stock held through lookup and void outages until the provider confirms void', async () => {
    scenario = 'timeout-empty';
    const accepted = await post(app1, 'provider-outage');
    expect(accepted.statusCode).toBe(202);
    const { orderId } = accepted.json<{ orderId: string }>();
    let lookupAvailable = false;
    let voidAvailable = false;
    const partiallyAvailable: PaymentClient = {
      ...payment,
      lookup: async (id) => lookupAvailable ? payment.lookup(id) : undefined,
      void: async (id, money) => voidAvailable ? payment.void(id, money) : undefined,
    };
    const stop = startCheckoutWorker(app2, second, { owner: 'test-2', payment: partiallyAvailable }, 25);
    const read = async () => {
      const { rows } = await first.query<{ status: string; attempts: number; lease_owner: string | null }>(
        'SELECT status, attempts, lease_owner FROM orders WHERE id = $1', [orderId],
      );
      return rows[0];
    };
    const makeDue = () => first.query(
      'UPDATE orders SET next_attempt_at = clock_timestamp() WHERE id = $1 AND lease_owner IS NULL', [orderId],
    );
    try {
      await makeDue();
      await expect.poll(read).toMatchObject({ status: 'PAYMENT_UNKNOWN', attempts: 2, lease_owner: null });
      expect(await counters()).toEqual({ available: 0, reserved: 1, sold: 0 });

      lookupAvailable = true;
      await makeDue();
      await expect.poll(read).toMatchObject({ status: 'VOID_PENDING', attempts: 3, lease_owner: null });
      expect(await counters()).toEqual({ available: 0, reserved: 1, sold: 0 });

      voidAvailable = true;
      await makeDue();
      await expect.poll(read).toMatchObject({ status: 'FAILED_VOIDED' });
      expect(await counters()).toEqual({ available: 1, reserved: 0, sold: 0 });
      expect((await post(app2, 'provider-outage')).rawPayload).toEqual(accepted.rawPayload);
      expect(await settledViolations(first, ledger)).toEqual([]);
    } finally {
      await stop();
    }
  }, 10_000);

  it('ignores a malformed not-found lookup and confirms the debit after a valid observation', async () => {
    scenario = 'timeout-debit';
    const accepted = await post(app1, 'bad-not-found');
    expect(accepted.statusCode).toBe(202);
    const { orderId } = accepted.json<{ orderId: string }>();
    let reportValid = false;
    const recovering: PaymentClient = {
      ...payment,
      lookup: async (id) => reportValid ? payment.lookup(id) : { paymentId: id, status: 'NOT_FOUND', amount: 1, currency: 'INR' },
    };
    const stop = startCheckoutWorker(app2, second, { owner: 'test-2', payment: recovering }, 25);
    const makeDue = () => first.query('UPDATE orders SET next_attempt_at = clock_timestamp() WHERE id = $1', [orderId]);
    try {
      await makeDue();
      await expect.poll(async () => (await first.query('SELECT status, attempts FROM orders WHERE id = $1', [orderId])).rows[0])
        .toMatchObject({ status: 'PAYMENT_UNKNOWN', attempts: 2 });
      expect(await counters()).toEqual({ available: 0, reserved: 1, sold: 0 });
      reportValid = true;
      await makeDue();
      await expect.poll(async () => (await state(orderId)).status).toBe('CONFIRMED');
      expect(await settledViolations(first, ledger)).toEqual([]);
    } finally {
      await stop();
    }
  });

  it('replays a terminal compensation response when the original checkout has no saved result', async () => {
    let reachedDebit!: () => void;
    let resume!: () => void;
    const charged = new Promise<void>((resolve) => { reachedDebit = resolve; });
    const resumed = new Promise<void>((resolve) => { resume = resolve; });
    pause = async () => { reachedDebit(); await resumed; };
    const original = post(app1, 'compensated-before-reply');
    const stop = startCheckoutWorker(app2, second, {
      owner: 'test-2', payment: { ...payment, lookup: async () => undefined },
    }, 25);
    try {
      await Promise.race([charged, setTimeout(2_000).then(() => { throw new Error('Charge never reached the failpoint'); })]);
      const { rows: [order] } = await first.query<{ id: string }>(`
        UPDATE orders SET next_attempt_at = clock_timestamp(), lease_expires_at = clock_timestamp(),
          reconcile_by = clock_timestamp() RETURNING id
      `);
      await expect.poll(async () => (await state(order.id)).status).toBe('FAILED_VOIDED');
      resume();
      const compensated = await original;
      expect(compensated.statusCode).toBe(503);
      expect(compensated.json()).toEqual({ orderId: order.id, status: 'FAILED_VOIDED' });
      expect((await post(app2, 'compensated-before-reply')).rawPayload).toEqual(compensated.rawPayload);
      expect(await counters()).toEqual({ available: 1, reserved: 0, sold: 0 });
      expect(await settledViolations(first, ledger)).toEqual([]);
    } finally {
      resume();
      await Promise.all([original, stop()]);
    }
  });

  it('flags replay, reservation, and payment mismatches that row constraints allow', async () => {
    const result = await post(app1, 'checked-order');
    expect(result.statusCode).toBe(201);
    const { orderId } = result.json<{ orderId: string }>();
    expect(await snapshotViolations(first)).toEqual([]);
    expect(await settledViolations(first, ledger)).toEqual([]);
    await first.query("DELETE FROM idempotency_keys WHERE operation = 'checkout'");
    await first.query("UPDATE reservations SET status = 'RELEASED'");
    await ledger.query('UPDATE ledger SET amount = amount + 1 WHERE payment_id = $1', [orderId]);
    expect(await snapshotViolations(first)).toEqual(expect.arrayContaining([
      `Missing or incomplete checkout replay for ${orderId}`,
      `Reservation state mismatch for ${orderId}`,
    ]));
    expect(await settledViolations(first, ledger)).toContain(`Payment amount or currency mismatch for ${orderId}`);
  });
});
