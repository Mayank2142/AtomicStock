import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { Agent, request } from 'node:http';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import type { Pool } from 'pg';
import { settledViolations, snapshotViolations } from './check.js';
import { fixture } from './fixtures.js';
import { preparePaidCrash, until, verifyRecovery } from './paid-crash.js';
import { isolatedStack } from './stack.js';

interface Job { key: string; body: string }
interface Reply { status: number; body: string; milliseconds: number }
interface StockTotal { sku_id: string; sellable: string; sold: string }
interface Attempt {
  key: string;
  phase: 'initial' | 'retry' | 'replay';
  milliseconds: number;
  outcome: string;
}

class CheckoutRetryExhausted extends Error {}

function option(name: string, fallback: number, min: number, max: number) {
  const raw = process.argv.find((arg) => arg.startsWith(`--${name}=`));
  const value = raw === undefined ? fallback : Number(raw.split('=')[1]);
  assert(Number.isInteger(value) && value >= min && value <= max, `Invalid --${name}`);
  return value;
}

const exact = process.argv.includes('--exact');
const chaos = process.argv.includes('--chaos');
const abundant = process.argv.includes('--abundant');
const sellDown = process.argv.includes('--sell-down');
const hotMode = process.argv.find((arg) => arg.startsWith('--hot-sku='))?.slice('--hot-sku='.length);
assert(hotMode === undefined || hotMode === 'baseline' || hotMode === 'fifo', 'Choose --hot-sku=baseline or --hot-sku=fifo');
assert(Number(exact) + Number(abundant) + Number(sellDown) + Number(Boolean(hotMode)) <= 1, 'Choose one load mode');
const hotSku = 'SKU-01';
const seed = option('seed', 101, 0, 0xffff_ffff);
const forcedDemand = sellDown ? fixture(seed).stock.flatMap((row) =>
  Array<string>(3 * Math.max(0, row.initial - row.safety_stock)).fill(row.sku_id)) : [];
const limit = chaos ? 5_100 : exact ? 5_500 : 5_000;
const count = sellDown ? forcedDemand.length : option('count', hotMode ? 1_000 : limit, hotMode ? 2 : 1, limit);
assert(!chaos || (exact && count >= 5_000), '--chaos requires the full --exact burst');
const concurrency = exact ? count : Math.min(count, option('concurrency', 300, 1, 500));
assert(!hotMode || concurrency > 1, 'The hot-SKU comparison needs a parallel baseline');
const overlay = chaos ? 'docker/chaos.compose.yaml' : sellDown || hotMode ? 'docker/payment-success.compose.yaml' : undefined;
const stack = isolatedStack('load', overlay);
const agent = new Agent({ keepAlive: true, maxSockets: concurrency, maxFreeSockets: concurrency });
const results: (Reply | undefined)[] = [];
const attempts: Attempt[] = [];
const latencies: number[] = [];
const demand = new Map<string, number>();
const metrics = { initialFlushed: 0, inFlight: 0, peak: 0, retries: 0, transportFailures: 0, requestRetryResponses: 0 };
const transportBySource: Record<string, number> = {};
let randomState = seed;

function pick(max: number) {
  randomState = (Math.imul(randomState, 1_664_525) + 1_013_904_223) >>> 0;
  return Math.floor((randomState / 2 ** 32) * max);
}

for (let i = forcedDemand.length - 1; i > 0; i--) {
  const other = pick(i + 1);
  [forcedDemand[i], forcedDemand[other]] = [forcedDemand[other], forcedDemand[i]];
}

const jobs = Array.from({ length: count }, (_, index): Job => {
  if (sellDown || hotMode) {
    const skuId = hotMode ? hotSku : forcedDemand[index];
    demand.set(skuId, (demand.get(skuId) ?? 0) + 1);
    return {
      key: `load-${index}`,
      body: JSON.stringify({ cart: { lines: [{ skuId, qty: 1 }], destination: { lat: 13, lon: 77 } } }),
    };
  }
  const ids = new Set([pick(50)]);
  if (index % 7 === 0) ids.add(pick(50));
  const lines = [...ids].map((value) => {
    const skuId = `SKU-${String(value + 1).padStart(2, '0')}`;
    demand.set(skuId, (demand.get(skuId) ?? 0) + 1);
    return { skuId, qty: 1 };
  });
  return {
    key: `load-${index}`,
    body: JSON.stringify({ cart: { lines, destination: { lat: 12 + pick(180) / 100, lon: 76 + pick(180) / 100 } } }),
  };
});

function http(base: string, path: string, job?: Job, attempt = 'warm'): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    let counted = false;
    let ended = false;
    const endCount = () => {
      ended = true;
      if (counted) {
        metrics.inFlight--;
        counted = false;
      }
    };
    const req = request(new URL(path, base), {
      method: job ? 'POST' : 'GET', agent,
      signal: AbortSignal.timeout(job ? 15_000 : 45_000),
      headers: job ? {
        'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(job.body),
        'Idempotency-Key': job.key, 'X-AtomicStock-Attempt': attempt,
      } : undefined,
    }, (res) => {
      endCount();
      const raw: Buffer[] = [];
      res.on('data', (chunk: Buffer) => raw.push(chunk));
      res.once('error', reject);
      res.once('end', () => resolve({
        status: res.statusCode ?? 0, body: Buffer.concat(raw).toString('utf8'), milliseconds: performance.now() - start,
      }));
    });
    req.once('finish', () => {
      if (attempt !== 'initial') return;
      metrics.initialFlushed++;
      if (ended) return;
      counted = true;
      metrics.inFlight++;
      metrics.peak = Math.max(metrics.peak, metrics.inFlight);
    });
    req.once('error', (error) => {
      endCount();
      reject(error);
    });
    req.end(job?.body);
  });
}

function recordTransport(source: string) {
  metrics.transportFailures++;
  transportBySource[source] = (transportBySource[source] ?? 0) + 1;
}

async function attemptCheckout(base: string, job: Job, phase: Attempt['phase']): Promise<Reply | undefined> {
  const start = performance.now();
  let reply: Reply;
  try {
    reply = await http(base, '/checkout', job, phase);
  } catch (error) {
    const detail = error as { code?: string; name?: string };
    const outcome = detail.code ?? detail.name ?? 'NETWORK_ERROR';
    attempts.push({ key: job.key, phase, milliseconds: performance.now() - start, outcome });
    if (phase !== 'replay') recordTransport(outcome);
    return;
  }
  attempts.push({ key: job.key, phase, milliseconds: reply.milliseconds, outcome: `HTTP_${reply.status}` });
  return reply;
}

async function checkOnce(base: string, job: Job, attempt: Attempt['phase']): Promise<Reply | undefined> {
  const reply = await attemptCheckout(base, job, attempt);
  if (!reply) return;
  if ([502, 504].includes(reply.status)) {
    if (attempt !== 'replay') recordTransport(`HTTP_${reply.status}`);
    return;
  }
  if (reply.status === 503 && reply.body.includes('"REQUEST_RETRY"')) {
    if (attempt !== 'replay') metrics.requestRetryResponses++;
    return;
  }
  assert([201, 202, 402, 409, 503].includes(reply.status),
    `Unexpected status for ${job.key}: ${reply.status} ${reply.body}`);
  return reply;
}

async function checkout(base: string, job: Job, firstPhase: Attempt['phase'] = 'initial'): Promise<Reply> {
  const start = firstPhase === 'retry' ? 1 : 0;
  for (let attempt = start; attempt < 7; attempt++) {
    const phase = attempt === start || firstPhase === 'replay' ? firstPhase : 'retry';
    if (attempt > 0) {
      if (phase === 'retry') metrics.retries++;
      await setTimeout(Math.min(1_000, 60 * 2 ** attempt));
    }
    const reply = await checkOnce(base, job, phase);
    if (reply) return reply;
  }
  throw new CheckoutRetryExhausted(`Checkout retry budget exhausted for ${job.key} during ${firstPhase}`);
}

async function runLimited(indices: number[], limit: number, work: (index: number) => Promise<void>) {
  let next = 0;
  const settled = await Promise.allSettled(Array.from({ length: Math.min(limit, indices.length) }, async () => {
    while (next < indices.length) await work(indices[next++]);
  }));
  const failure = settled.find((result) => result.status === 'rejected');
  if (failure?.status === 'rejected') throw failure.reason;
}

function proxyConcurrency(log: string) {
  const targets = new Map<string, number>();
  const statuses: Record<number, number> = {};
  const events: [number, number][] = [];
  for (const line of log.split(/\r?\n/)) {
    const match = line.match(/\|\s+(\d+\.\d+) (\d+\.\d+) (\d+) (\S+) initial POST \/checkout /);
    if (!match) continue;
    const [, end, duration, status, target] = match;
    const code = Number(status);
    statuses[code] = (statuses[code] ?? 0) + 1;
    const finishMs = Math.round(Number(end) * 1_000);
    const durationMs = Math.round(Number(duration) * 1_000);
    if (durationMs) events.push([finishMs - durationMs, 1], [finishMs, -1]);
    if (target.endsWith(':3000')) targets.set(target, (targets.get(target) ?? 0) + 1);
  }
  events.sort(([a, changeA], [b, changeB]) => a - b || changeA - changeB);
  let active = 0;
  let peak = 0;
  for (const [, delta] of events) {
    active += delta;
    peak = Math.max(peak, active);
  }
  return { peak, statuses, upstreams: Object.fromEntries(targets) };
}

function poolQueuePeaks(log: string): Record<string, number> {
  const peaks: Record<string, number> = {};
  for (const line of log.split(/\r?\n/)) {
    const json = line.slice(line.indexOf('{'));
    if (!json.includes('"db-pool-sample"')) continue;
    const { replica, waiting } = JSON.parse(json) as { replica: string; waiting: number };
    peaks[replica] = Math.max(peaks[replica] ?? 0, waiting);
  }
  return peaks;
}

async function waitForSettlement(app: Pool) {
  const deadline = performance.now() + 155_000;
  do {
    const { rows: [row] } = await app.query<{ held: string }>('SELECT coalesce(sum(reserved), 0) AS held FROM stock');
    if (row.held === '0') return;
    await setTimeout(500);
  } while (performance.now() < deadline);
  throw new Error('Reserved stock did not settle after the workload');
}

async function ledgerSnapshot(app: Pool, payment: Pool) {
  const [orders, entries] = await Promise.all([
    app.query('SELECT id, status FROM orders ORDER BY id'),
    payment.query('SELECT * FROM ledger ORDER BY payment_id, kind'),
  ]);
  return { orders: orders.rows, entries: entries.rows };
}

let app: Pool | undefined;
let payment: Pool | undefined;
let journal: string | undefined;
try {
  const runtime = await stack.start(seed);
  const { base, app: appPool, payment: paymentPool } = runtime;
  app = appPool;
  payment = paymentPool;
  console.log(runtime.seeded);
  if (abundant) {
    await app.query(`
      UPDATE stock SET initial = initial + 5000, available = available + 5000
      WHERE (sku_id, node_id) IN (SELECT DISTINCT ON (sku_id) sku_id, node_id FROM stock ORDER BY sku_id, node_id)
    `);
  }
  if (hotMode) {
    // Concentrate every sellable unit of the hot SKU on the same stock row in both runs.
    const stock = await appPool.query(`
      WITH fixture AS (
        SELECT node_id, CASE WHEN row_number() OVER (ORDER BY node_id) = 1
          THEN safety_stock + $2::integer ELSE least(initial, safety_stock) END AS units
        FROM stock WHERE sku_id = $1
      )
      UPDATE stock SET initial = fixture.units, available = fixture.units
      FROM fixture WHERE stock.sku_id = $1 AND stock.node_id = fixture.node_id
    `, [hotSku, count]);
    assert(stock.rowCount, `Seed ${seed} has no stock row for ${hotSku}`);
  }
  journal = join('harness', 'results', stack.project);
  await mkdir(journal, { recursive: true });
  await writeFile(join(journal, 'requests.ndjson'), jobs.map((job) => JSON.stringify(job)).join('\n') + '\n');
  if (exact || hotMode) {
    try {
      await Promise.all(Array.from({ length: concurrency }, async () => {
        // Docker can take longer to establish the connections than to reuse them for checkout.
        const warmed = await http(base, '/_connection_warmup');
        assert.equal(warmed.status, 404);
      }));
    } catch (error) {
      throw new Error(`Could not warm all ${concurrency} proxy connections before the burst`, { cause: error });
    }
  }
  const crash = chaos ? await preparePaidCrash(stack, base, appPool, paymentPool, true) : undefined;

  const beginning = performance.now();
  const indices = jobs.map((_, index) => index);
  const started: number[] = [];
  let violation: unknown;
  let kill: { killedAt: number; inFlightAtKill: number } | undefined;
  let checking: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (checking) return;
    checking = snapshotViolations(appPool).then((rows) => {
      if (rows.length) violation = rows;
    }).catch((error: unknown) => { violation = error; }).finally(() => { checking = undefined; });
  }, 300);
  try {
    if (exact) {
      const retries: number[] = [];
      const burst = runLimited(indices, concurrency, async (index) => {
        started[index] = performance.now();
        const first = await checkOnce(base, jobs[index], 'initial');
        if (first) {
          results[index] = first;
          latencies[index] = performance.now() - started[index];
        } else {
          retries.push(index);
        }
      });
      await Promise.all([burst, crash && (async () => {
        await until(async () => metrics.initialFlushed === count && metrics.peak >= 5_000 ? true : undefined,
          7_500, 'the full checkout burst');
        // The client write can finish before NGINX receives the request across Docker's port forward.
        await setTimeout(150);
        assert(metrics.inFlight > 0, 'The original burst must still be active before killing app-1');
        const { rows: [target] } = await appPool.query<{ status: string }>(
          'SELECT status FROM orders WHERE id = $1', [crash.orderId],
        );
        assert.equal(target?.status, 'PAYMENT_PENDING', 'App-1 must be killed before shipping the paid order');
        await stack.compose('kill', '-s', 'SIGKILL', 'app-1');
        kill = { killedAt: performance.now(), inFlightAtKill: metrics.inFlight };
        assert(kill.inFlightAtKill > 0, 'app-1 must exit while the original burst is still in flight');
        console.log(JSON.stringify({
          status: 'replica_killed_during_burst', orderId: crash.orderId, inFlight: kill.inFlightAtKill,
        }));
      })()]);
      await runLimited(retries, 300, async (index) => {
        results[index] = await checkout(base, jobs[index], 'retry');
        latencies[index] = performance.now() - started[index];
      });
    } else {
      // All hot-SKU jobs arrive at the start. A single worker models one checkout at a time in its FIFO queue.
      await runLimited(indices, hotMode === 'fifo' ? 1 : concurrency, async (index) => {
        const sent = hotMode ? beginning : performance.now();
        results[index] = await checkout(base, jobs[index]).catch((error: unknown) => {
          if (!hotMode || !(error instanceof CheckoutRetryExhausted)) throw error;
          return undefined;
        });
        latencies[index] = performance.now() - sent;
      });
    }
    await writeFile(join(journal, 'responses.ndjson'), jobs.map(({ key }, index) => {
      const reply = results[index];
      return JSON.stringify(reply ? { key, ...reply } : { key, outcome: 'RETRY_BUDGET_EXHAUSTED' });
    }).join('\n') + '\n');
  } finally {
    clearInterval(timer);
    await checking;
  }
  assert.equal(violation, undefined, `Inventory mismatch during load: ${JSON.stringify(violation)}`);
  const elapsedMs = performance.now() - beginning;
  const proxyLog = await stack.compose('logs', '--no-color', 'nginx');
  if (chaos) await writeFile(join(journal, 'nginx.log'), proxyLog + '\n');
  const observed = proxyConcurrency(proxyLog);
  const poolWaitingPeak = poolQueuePeaks(await stack.compose('logs', '--no-color', 'app-1', 'app-2'));
  assert.equal(Object.keys(observed.upstreams).length, 2, 'Expected both replicas to serve the workload');
  const assessmentConcurrencyMet = metrics.peak >= 5_000 && observed.peak >= 5_000;
  let recovery: { orderId: string; inFlightAtKill: number; recoveredMs: number; sampledMs: number } | undefined;
  if (crash && kill) {
    assert(assessmentConcurrencyMet, `Combined burst reached ${metrics.peak} at the client and ${observed.peak} at NGINX`);
    const observedAt = await verifyRecovery(appPool, base, crash);
    const recoveredMs = Math.round(observedAt - kill.killedAt);
    console.log(JSON.stringify({ status: 'survivor_confirmed', orderId: crash.orderId, recoveredMs }));
    await setTimeout(Math.max(0, 360_000 - (performance.now() - kill.killedAt)));
    const { rows: [sample] } = await appPool.query<{ reserved: string; abandoned_expired: boolean }>(`
      SELECT coalesce(sum(reserved), 0) AS reserved,
        (SELECT status = 'EXPIRED' FROM reservations WHERE id = $1) AS abandoned_expired
      FROM stock
    `, [crash.abandonedId]);
    recovery = {
      orderId: crash.orderId, inFlightAtKill: kill.inFlightAtKill, recoveredMs,
      sampledMs: Math.round(performance.now() - kill.killedAt),
    };
    assert.equal(sample.reserved, '0', 'Stock was still reserved at the six-minute checkpoint');
    assert.equal(sample.abandoned_expired, true, 'The five-minute abandoned hold did not expire');
    assert.equal(await stack.compose('ps', '--status', 'running', '-q', 'app-1'), '');
  } else {
    assert(!chaos, 'The timed run must kill app-1');
    await waitForSettlement(appPool);
  }
  assert.deepEqual(await snapshotViolations(appPool), []);
  assert.deepEqual(await settledViolations(appPool, paymentPool), []);

  const sampled = indices.filter((index) => results[index] !== undefined);
  const replayCount = Math.min(sampled.length, 500);
  for (let i = sampled.length - 1; i > 0; i--) {
    const j = pick(i + 1);
    [sampled[i], sampled[j]] = [sampled[j], sampled[i]];
  }
  const snapshot = await ledgerSnapshot(appPool, paymentPool);
  const beforeReplay = attempts.length;
  for (const index of sampled.slice(0, replayCount)) {
    const replay = await checkout(base, jobs[index], 'replay');
    const original = results[index]!;
    assert.equal(replay.status, original.status, `Replay status changed for ${jobs[index].key}`);
    assert.equal(replay.body, original.body, `Replay body changed for ${jobs[index].key}`);
  }
  assert.deepEqual(await ledgerSnapshot(appPool, paymentPool), snapshot);

  const { rows } = await appPool.query<StockTotal>(`
    SELECT sku_id, sum(initial - least(initial, safety_stock)) AS sellable, sum(sold) AS sold
    FROM stock GROUP BY sku_id ORDER BY sku_id
  `);
  const stock = rows.map((row) => ({
    sku: row.sku_id, sellable: Number(row.sellable), sold: Number(row.sold), demand: demand.get(row.sku_id) ?? 0,
  }));
  const total = stock.reduce((sum, row) => ({
    sold: sum.sold + row.sold, sellable: sum.sellable + row.sellable,
    opportunity: sum.opportunity + Math.min(row.sellable, row.demand),
  }), { sold: 0, sellable: 0, opportunity: 0 });
  const replies = results.filter((reply) => reply !== undefined);
  const busy = replies.filter(({ status, body }) => status === 503 && body.includes('"INVENTORY_BUSY"')).length;
  const statuses: Record<number, number> = {};
  for (const reply of replies) statuses[reply.status] = (statuses[reply.status] ?? 0) + 1;
  const unknownOutcomes = (await appPool.query<{ status: string; count: number }>(`
    SELECT o.status, count(*)::integer AS count FROM orders o JOIN idempotency_keys k
      ON k.operation = 'checkout' AND k.idempotency_key = o.idempotency_key
    WHERE k.response_status = 202
    GROUP BY o.status ORDER BY o.status
  `)).rows;
  latencies.sort((a, b) => a - b);
  const report = {
    scenario: hotMode ? 'hot-sku' : chaos ? 'assessment-concurrency-and-crash' : abundant ? 'abundant'
      : exact ? 'assessment-concurrency' : sellDown ? 'sell-down' : 'sustained',
    seed, count, concurrency, elapsedMs, statuses,
    hotSku: hotMode ? {
      skuId: hotSku,
      mode: hotMode,
      confirmed: statuses[201] ?? 0,
      retryExhausted: count - replies.length,
      confirmedPerSecond: (statuses[201] ?? 0) * 1_000 / latencies.at(-1)!,
    } : undefined,
    ...metrics, transportBySource, proxyPeak: observed.peak, proxyInitialStatuses: observed.statuses,
    upstreams: observed.upstreams, poolWaitingPeak, replayCount,
    replayRetries: attempts.length - beforeReplay - replayCount, unknownOutcomes,
    p95Ms: latencies[Math.ceil(latencies.length * 0.95) - 1],
    busy, busyRate: busy / count, ...total,
    sellThrough: total.sellable ? total.sold / total.sellable : null,
    sellThroughOpportunity: total.opportunity ? total.sold / total.opportunity : null,
    stock, assessmentConcurrencyMet, recovery,
  };
  await writeFile(join(journal, 'summary.json'), JSON.stringify(report, null, 2) + '\n');
  const { stock: _stock, ...summary } = report;
  console.log(JSON.stringify({ ...summary, journal }));
  if (exact) assert(report.assessmentConcurrencyMet, 'The observed peak fell short of 5,000 concurrent requests');
  if (report.hotSku) {
    assert.equal(stock.find((row) => row.sku === hotSku)?.sellable, count, 'Hot-SKU stock must match offered demand');
    const { confirmed, retryExhausted } = report.hotSku;
    assert(report.sold >= confirmed && report.sold <= confirmed + (statuses[202] ?? 0) + retryExhausted,
      'Hot-SKU stock must match confirmed and unresolved client outcomes');
    assert(report.hotSku.confirmed > 0, 'The hot-SKU workload must make progress');
  }
  if (sellDown) assert.equal(report.sold, report.sellable, 'Forced-success sales must reach the safety floor');
  if (abundant && count >= 500) {
    for (const status of [201, 202, 402]) assert(statuses[status] > 0, `Abundant stock did not exercise HTTP ${status}`);
    assert.equal(statuses[409] ?? 0, 0, 'Checkout reported a stock-out on the abundant fixture');
  }
  if (abundant && count === 5_000) {
    for (const status of ['CONFIRMED', 'FAILED_VOIDED']) {
      assert(unknownOutcomes.some((row) => row.status === status), `No unknown payment settled as ${status}`);
    }
  }
} finally {
  agent.destroy();
  try {
    if (journal) await writeFile(join(journal, 'attempts.ndjson'), attempts.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
  } finally {
    await Promise.all([app?.end(), payment?.end()]);
    await stack.stop();
  }
}
