import assert from 'node:assert/strict';
import { setTimeout } from 'node:timers/promises';
import type { Pool } from 'pg';
import { settledViolations, snapshotViolations } from './check.js';
import { postCart, preparePaidCrash, until, verifyRecovery } from './paid-crash.js';
import { isolatedStack } from './stack.js';

const stack = isolatedStack('crash', 'docker/chaos.compose.yaml');
const { compose, project } = stack;
const production = process.argv.includes('--production');
const seed = Number(process.argv.find((arg) => arg.startsWith('--seed='))?.slice(7) ?? 101);
async function backgroundCheckout(base: string, sku: string, index: number) {
  const id = `background-${index}`;
  await until(async () => {
    const result = await postCart(base, 'checkout', id, sku).catch(() => undefined);
    if (!result) return;
    const body = await result.text();
    if ([502, 504].includes(result.status)
      || (result.status === 503 && body.includes('"REQUEST_RETRY"'))) return;
    assert([201, 202, 402, 409, 503].includes(result.status), `Unexpected checkout result ${result.status}`);
    return true;
  }, 45_000, `background checkout ${id}`);
}

let app: Pool | undefined;
let payment: Pool | undefined;
try {
  console.log(JSON.stringify({ project, production, status: 'starting' }));
  const { seeded, base, app: appPool, payment: paymentPool } = await stack.start(seed);
  app = appPool;
  payment = paymentPool;
  console.log(seeded);
  const crash = await preparePaidCrash(stack, base, appPool, paymentPool, production);
  const traffic = Promise.all(Array.from({ length: 32 }, (_, index) => backgroundCheckout(base, crash.background, index)));
  await compose('kill', '-s', 'SIGKILL', 'app-1');
  const killedAt = performance.now();
  console.log(JSON.stringify({ status: 'replica_killed', orderId: crash.orderId }));
  const [recoveredAt] = await Promise.all([verifyRecovery(appPool, base, crash), traffic]);
  const recoveredMs = Math.round(recoveredAt - killedAt);
  console.log(JSON.stringify({ status: 'survivor_confirmed', recoveredMs, survivor: 'app-2' }));

  if (production) await setTimeout(Math.max(0, 360_000 - (performance.now() - killedAt)));
  await until(async () => {
    const { rows: [stock] } = await appPool.query<{ held: string }>('SELECT sum(reserved) AS held FROM stock');
    return stock.held === '0' ? true : undefined;
  }, production ? 0 : 50_000, 'zero reserved stock');
  assert.deepEqual(await snapshotViolations(appPool), []);
  assert.deepEqual(await settledViolations(appPool, paymentPool), []);
  assert.equal(await compose('ps', '--status', 'running', '-q', 'app-1'), '');
  console.log(JSON.stringify({
    valid: true, production, recoveredMs, sampledMs: Math.round(performance.now() - killedAt),
    reserved: 0, survivor: 'app-2',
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
