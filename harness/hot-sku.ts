import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const modes = ['baseline', 'fifo'] as const;
type Mode = typeof modes[number];

interface LoadReport {
  count: number;
  seed: number;
  concurrency: number;
  p95Ms: number;
  busy: number;
  retries: number;
  replayCount: number;
  proxyPeak: number;
  journal: string;
  hotSku: { skuId: string; mode: Mode; confirmed: number; retryExhausted: number; confirmedPerSecond: number };
}

const options = process.argv.slice(2);
assert(options.every((arg) => /^--(seed|count|concurrency)=\d+$/.test(arg)),
  'Supported options are --seed=<n>, --count=<n>, and --concurrency=<n>');

const samples: Record<Mode, LoadReport[]> = { baseline: [], fifo: [] };
for (let round = 1; round <= 3; round++) {
  const order = round % 2 === 1 ? modes : [...modes].reverse();
  for (const mode of order) {
    console.log(`Hot SKU round ${round}, ${mode}`);
    const { stdout } = await run(process.execPath, ['dist/harness/load.js', ...options, `--hot-sku=${mode}`]);
    const report = JSON.parse(stdout.trimEnd().split(/\r?\n/).at(-1)!) as LoadReport;
    assert.equal(report.hotSku.mode, mode);
    if (mode === 'fifo') assert.equal(report.proxyPeak, 1, 'FIFO must permit just one active hot-SKU checkout');
    samples[mode].push(report);
    const { hotSku, p95Ms, busy, retries, journal } = report;
    console.log(JSON.stringify({ round, hotSku, p95Ms, busy, retries, journal }));
  }
}

function median(values: number[]) {
  return values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
}

const baseline = median(samples.baseline.map((report) => report.hotSku.confirmedPerSecond));
const fifo = median(samples.fifo.map((report) => report.hotSku.confirmedPerSecond));
const report = {
  seed: samples.baseline[0].seed,
  count: samples.baseline[0].count,
  sku: samples.baseline[0].hotSku.skuId,
  baselineParallelism: samples.baseline[0].concurrency,
  fifoParallelism: 1,
  baselineMedianConfirmedPerSecond: baseline,
  fifoMedianConfirmedPerSecond: fifo,
  baselineMedianP95Ms: median(samples.baseline.map((sample) => sample.p95Ms)),
  fifoMedianP95Ms: median(samples.fifo.map((sample) => sample.p95Ms)),
  fifoThroughputChangePercent: (fifo / baseline - 1) * 100,
  samples,
};
const journal = await mkdtemp(join('harness', 'results', 'atomicstock-hot-sku-'));
await writeFile(join(journal, 'summary.json'), JSON.stringify(report, null, 2) + '\n');
const { samples: _samples, ...summary } = report;
console.log(JSON.stringify({ ...summary, journal }));
