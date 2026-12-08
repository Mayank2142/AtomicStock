import assert from 'node:assert/strict';
import { setTimeout } from 'node:timers/promises';
import type { Pool } from 'pg';
import type { isolatedStack } from './stack.js';

type Stack = ReturnType<typeof isolatedStack>;

export async function until<T>(read: () => Promise<T | undefined>, budget: number, task: string): Promise<T> {
  const expires = performance.now() + budget;
  do {
    const value = await read();
    if (value !== undefined) return value;
    await setTimeout(100);
  } while (performance.now() < expires);
  throw new Error(`Timed out waiting for ${task}`);
}

export function postCart(
  base: string, route: 'checkout' | 'reservations', id: string, skuId: string, target?: string, timeoutMs = 12_000,
) {
  return fetch(`${base}/${route}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', 'Idempotency-Key': id,
      ...(target ? { 'X-AtomicStock-Harness-Target': target } : {}),
    },
    body: JSON.stringify({ cart: { lines: [{ skuId, qty: 1 }], destination: { lat: 13, lon: 77 } } }),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

export async function preparePaidCrash(
  stack: Stack,
  base: string,
  app: Pool,
  payment: Pool,
  includeAbandoned: boolean,
) {
  const { rows: skus } = await app.query<{ sku_id: string }>(`
    SELECT DISTINCT sku_id FROM stock WHERE available > least(initial, safety_stock)
    ORDER BY sku_id LIMIT 3
  `);
  assert.equal(skus.length, 3, 'Crash fixture needs three distinct sellable SKUs');
  const [target, background, abandonedSku] = skus.map(({ sku_id }) => sku_id);
  let abandonedId: string | undefined;
  if (includeAbandoned) {
    const held = await postCart(base, 'reservations', 'abandoned', abandonedSku);
    assert.equal(held.status, 201);
    ({ reservationId: abandonedId } = await held.json() as { reservationId: string });
    const { rows: [reservation] } = await app.query<{ has_ttl: boolean }>(`
      SELECT status = 'HELD' AND expires_at - clock_timestamp() BETWEEN interval '295 seconds' AND interval '300 seconds'
        AS has_ttl FROM reservations WHERE id = $1
    `, [abandonedId]);
    assert(reservation?.has_ttl, 'The abandoned reservation must begin with the real five-minute TTL');
  }

  const key = 'after-debit-kill';
  const original = postCart(base, 'checkout', key, target, 'app-1', 25_000).then(async (reply) => {
    await reply.text();
    return reply.status;
  }).catch(() => undefined);
  const orderId = await until(async () => {
    const logs = await stack.compose('logs', '--no-color', 'app-1');
    if (!logs.includes('post-charge-failpoint')) return;
    const { rows: [order] } = await app.query<{ id: string; status: string }>(
      'SELECT id, status FROM orders WHERE idempotency_key = $1', [key],
    );
    assert.equal(order.status, 'PAYMENT_PENDING');
    const { rowCount } = await payment.query(
      "SELECT 1 FROM ledger WHERE payment_id = $1 AND kind = 'DEBIT'", [order.id],
    );
    assert.equal(rowCount, 1, 'The debit must be durable before killing app-1');
    return order.id;
  }, 10_000, 'the post-charge failpoint');
  return { orderId, key, target, background, abandonedId, original };
}

export async function verifyRecovery(app: Pool, base: string, crash: Awaited<ReturnType<typeof preparePaidCrash>>) {
  assert.notEqual(await crash.original, 201, 'The original checkout must be interrupted');
  const settled = await until(async () => {
    const { rows: [order] } = await app.query<{ status: string; settled_by: string }>(
      'SELECT status, settled_by FROM orders WHERE id = $1', [crash.orderId],
    );
    return order.status === 'CONFIRMED' ? order : undefined;
  }, 60_000, 'confirmation by the surviving replica');
  assert.equal(settled.settled_by, 'app-2');
  const observedAt = performance.now();
  const replay = await until(async () => {
    const reply = await postCart(base, 'checkout', crash.key, crash.target).catch(() => undefined);
    if (!reply) return;
    const body = await reply.text();
    if (reply.status === 201) return JSON.parse(body) as unknown;
  }, 10_000, 'the interrupted checkout replay');
  assert.deepEqual(replay, { orderId: crash.orderId, status: 'CONFIRMED' });
  return observedAt;
}
