import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { object, parseCart, type Cart } from './cart.js';
import { transaction } from './db.js';
import {
  admissionWaitMs, admitKey, backoff, completeKey, databaseUnavailable, errorCode, fingerprint, inFlightWaitMs, KeyLocked, parseKey,
  readReplay, response, retryResponse, send, type StoredResponse,
} from './idempotency.js';
import { changeStock, createHold, heldSlices, StockChanged } from './inventory.js';

const operation = 'reserve';
const reservationAttempts = 4;

async function reserve(
  pool: Pool,
  key: string,
  cart: Cart,
  ttlMs: number,
  waiting: () => boolean,
): Promise<StoredResponse> {
  const hash = fingerprint(cart);
  const startedAt = performance.now();
  const inFlightDeadline = startedAt + inFlightWaitMs;
  let deadline = startedAt + admissionWaitMs;
  let retryCount = 0;
  while (waiting() && performance.now() < deadline) {
    const stored = await readReplay(pool, operation, key, hash);
    if (stored && stored !== 'waiting') return stored;
    if (stored === 'waiting') deadline = inFlightDeadline;
    if (!stored) {
      try {
        const created = await transaction(pool, async (client) => {
          if (!await admitKey(client, operation, key, hash)) return;
          const outcome = await createHold(client, cart, ttlMs, 'HELD', retryCount >= reservationAttempts);
          const result = 'result' in outcome ? outcome.result : response(201, {
            reservationId: outcome.hold.id, status: 'HELD', expiresAt: outcome.hold.expiresAt,
            amount: outcome.hold.amount, currency: outcome.hold.currency,
          });
          await completeKey(client, operation, key, result);
          return result;
        });
        if (created) return created;
      } catch (error) {
        const code = errorCode(error);
        if (error instanceof StockChanged || code === '55P03' || code === '40P01' || code === '40001') {
          retryCount++;
        } else if (error instanceof KeyLocked) {
          deadline = inFlightDeadline;
        } else {
          throw error;
        }
      }
    }
    await backoff(deadline === inFlightDeadline ? 100 : 25);
  }
  return retryResponse;
}

export function reservationApi(app: FastifyInstance, pool: Pool, ttlMs = 300_000): void {
  app.post('/reservations', async (request, reply) => {
    const key = parseKey(request.headers['idempotency-key']);
    const cart = parseCart(object(request.body)?.cart);
    if (!key) return send(reply, response(400, { code: 'INVALID_IDEMPOTENCY_KEY' }));
    if (!cart) return send(reply, response(400, { code: 'INVALID_CART' }));
    try {
      return send(reply, await reserve(pool, key, cart, ttlMs, () => !reply.raw.destroyed));
    } catch (error) {
      if (!databaseUnavailable(error)) throw error;
      request.log.warn({ err: error }, 'reservation outcome requires a retry');
      return send(reply, retryResponse);
    }
  });
}

export async function reapExpired(pool: Pool): Promise<number> {
  return transaction(pool, async (client) => {
    await client.query("SET LOCAL lock_timeout = '500ms'");
    const { rows } = await client.query<{ id: string }>(`
      SELECT id FROM reservations
      WHERE status = 'HELD' AND expires_at <= clock_timestamp()
      ORDER BY expires_at, id LIMIT 64 FOR UPDATE SKIP LOCKED
    `);
    if (!rows.length) return 0;
    const ids = rows.map((row) => row.id);
    await changeStock(client, await heldSlices(client, ids), 'release');
    await client.query("UPDATE reservations SET status = 'EXPIRED' WHERE id = ANY($1::uuid[])", [ids]);
    return ids.length;
  });
}

export function startReaper(app: FastifyInstance, pool: Pool, intervalMs = 1_000) {
  let running: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (running) return;
    running = reapExpired(pool)
      .then(() => {})
      .catch((error: unknown) => app.log.error({ err: error }, 'expiry pass failed'))
      .finally(() => { running = undefined; });
  }, intervalMs);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await running;
  };
}
