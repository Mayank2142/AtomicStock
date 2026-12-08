import assert from 'node:assert/strict';
import { setTimeout } from 'node:timers/promises';
import type { Pool } from 'pg';
import { settledViolations, snapshotViolations } from './check.js';
import { isolatedStack } from './stack.js';

const stack = isolatedStack('crash', 'docker/chaos.compose.yaml');
const { compose, project } = stack;
const production = process.argv.includes('--production');
const seed = Number(process.argv.find((arg) => arg.startsWith('--seed='))?.slice(7) ?? 101);
const key = 'after-debit-kill';
const cart = (skuId: string) => ({ cart: { lines: [{ skuId, qty: 1 }], destination: { lat: 13, lon: 77 } } });

async function until<T>(read: () => Promise<T | undefined>, budget: number): Promise<T> {
  const expires = performance.now() + budget;
  do {
    const value = await read();
    if (value !== undefined) return value;
    await setTimeout(200);
  } while (performance.now() < expires);
  throw new Error('Timed out observing the crash checkpoint');
}

function write(base: string, route: string, id: string, skuId: string, target?: string) {
  return fetch(`${base}/${route}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', 'Idempotency-Key': id,
      ...(target ? { 'X-AtomicStock-Harness-Target': target } : {}),
    },
    body: JSON.stringify(cart(skuId)),
    signal: AbortSignal.timeout(12_000),
  });
}

async function backgroundCheckout(base: string, sku: string, index: number) {
  const id = `background-${index}`;
  await until(async () => {
    const result = await write(base, 'checkout', id, sku).catch(() => undefined);
    if (!result) return;
    const body = await result.text();
    if ([502, 504].includes(result.status)
      || (result.status === 503 && body.includes('"REQUEST_RETRY"'))) return;
    assert([201, 202, 402, 409, 503].includes(result.status), `Unexpected checkout result ${result.status}`);
    return true;
  }, 45_000);
}

let app: Pool | undefined;
let payment: Pool | undefined;
try {
  console.log(JSON.stringify({ project, production, status: 'starting' }));
  const { seeded, base, app: appPool, payment: paymentPool } = await stack.start(seed);
  app = appPool;
  payment = paymentPool;
  console.log(seeded);
  const { rows: skus } = await appPool.query<{ sku_id: string }>(`
    SELECT DISTINCT sku_id FROM stock WHERE available > least(initial, safety_stock)
    ORDER BY sku_id LIMIT 3
  `);
  assert.equal(skus.length, 3, 'Crash fixture needs three distinct sellable SKUs');
  const [target, background, abandonedSku] = skus.map(({ sku_id }) => sku_id);
  if (production) {
    const abandoned = await write(base, 'reservations', 'abandoned', abandonedSku);
    assert.equal(abandoned.status, 201);
    await abandoned.text();
  }

  const original = write(base, 'checkout', key, target, 'app-1').catch(() => undefined);
  const order = await until(async () => {
    const logs = await compose('logs', '--no-color', 'app-1');
    if (!logs.includes('post-charge-failpoint')) return;
    const { rows: [target] } = await appPool.query<{ id: string; status: string }>(
      'SELECT id, status FROM orders WHERE idempotency_key = $1', [key],
    );
    assert.equal(target.status, 'PAYMENT_PENDING');
    const { rowCount } = await paymentPool.query(
      "SELECT 1 FROM ledger WHERE payment_id = $1 AND kind = 'DEBIT'", [target.id],
    );
    assert.equal(rowCount, 1, 'The debit must be durable before killing the request owner');
    return target;
  }, 10_000);

  const traffic = Promise.all(Array.from({ length: 32 }, (_, index) => backgroundCheckout(base, background, index)));
  const killedAt = performance.now();
  await compose('kill', '-s', 'SIGKILL', 'app-1');
  console.log(JSON.stringify({ status: 'replica_killed', orderId: order.id }));
  await Promise.all([original, traffic]);

  const settled = await until(async () => {
    const { rows: [current] } = await appPool.query<{ status: string; settled_by: string }>(
      'SELECT status, settled_by FROM orders WHERE id = $1', [order.id],
    );
    return current.status === 'CONFIRMED' ? current : undefined;
  }, 50_000);
  assert.equal(settled.settled_by, 'app-2');
  const recoveredMs = Math.round(performance.now() - killedAt);
  const replay = await until(async () => {
    const result = await write(base, 'checkout', key, target);
    const body = await result.text();
    return result.status === 201 ? JSON.parse(body) : undefined;
  }, 5_000);
  assert.deepEqual(replay, { orderId: order.id, status: 'CONFIRMED' });
  console.log(JSON.stringify({ status: 'survivor_confirmed', recoveredMs, survivor: settled.settled_by }));

  if (production) await setTimeout(Math.max(0, 360_000 - (performance.now() - killedAt)));
  await until(async () => {
    const { rows: [stock] } = await appPool.query<{ held: string }>('SELECT sum(reserved) AS held FROM stock');
    return stock.held === '0' ? true : undefined;
  }, production ? 0 : 50_000);
  assert.deepEqual(await snapshotViolations(appPool), []);
  assert.deepEqual(await settledViolations(appPool, paymentPool), []);
  assert.equal(await compose('ps', '--status', 'running', '-q', 'app-1'), '');
  console.log(JSON.stringify({
    valid: true, production, recoveredMs, sampledMs: Math.round(performance.now() - killedAt),
    reserved: 0, survivor: settled.settled_by,
  }));
} catch (error) {
  try {
    console.error(await compose('logs', '--no-color', '--tail', '12', 'nginx', 'app-2'));
  } catch {
    // Keep the original test failure if the stack never started.
  }
  throw error;
} finally {
  await Promise.all([app?.end(), payment?.end()]);
  await stack.stop();
}
