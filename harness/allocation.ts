import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { allocate, type StockOption } from '../backend/src/allocator.js';
import type { Cart } from '../backend/src/cart.js';

export function referenceDistance(option: StockOption, target: Cart['destination']): number {
  const radians = (degrees: number) => degrees * Math.PI / 180;
  const difference = Math.sin(radians((option.latitude - target.lat) / 2)) ** 2
    + Math.cos(radians(option.latitude)) * Math.cos(radians(target.lat))
      * Math.sin(radians((option.longitude - target.lon) / 2)) ** 2;
  const bounded = Math.min(1, difference);
  return Math.round(12_742_000 * Math.atan2(Math.sqrt(bounded), Math.sqrt(1 - bounded)));
}

export function independentGreedy(cart: Cart, options: StockOption[]) {
  const chosen = new Map<string, number>();
  for (const request of cart.lines) {
    let remaining = request.qty;
    const nodes = options.filter((row) => row.sku_id === request.skuId).map((row) => ({
      id: row.node_id, qty: row.sellable, distance: referenceDistance(row, cart.destination),
    })).sort((a, b) => a.distance - b.distance || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const node of nodes) {
      if (remaining <= 0) break;
      if (node.qty <= 0) continue;
      chosen.set(node.id, node.distance);
      remaining -= node.qty;
    }
    if (remaining > 0) return;
  }
  return {
    nodes: [...chosen.keys()].sort(),
    distance: [...chosen.values()].reduce((sum, value) => sum + value, 0),
  };
}

export function allocationFixtures(seed = 101) {
  const carts = [];
  for (let i = 0; i < 60; i++) {
    const lines = Array.from({ length: 2 + i % 3 }, (_, index) => ({
      skuId: String.fromCharCode(65 + index), qty: 2,
    }));
    const cart = { lines, destination: { lat: 12, lon: 77 } };
    const options: StockOption[] = [];
    function stock(sku: string, node: string, distance: number, qty: number, floor = 0) {
      options.push({
        sku_id: sku, node_id: node, sellable: qty, effective_floor: floor,
        latitude: 12 + distance / 1_000, longitude: 77,
      });
    }
    for (const [j, line] of lines.entries()) {
      stock(line.skuId, `NEAR-${j}`, 4 + (seed + i + j) % 13, 2, i % 5);
      stock(line.skuId, `LOW-${j}`, 1, 0, 2);
      if (i % 3 !== 2) stock(line.skuId, 'COMBINED', 35 + i, 2);
      else {
        for (let k = 0; k < 7; k++) stock(line.skuId, `ALT-${j}-${k}`, 25 + k, 2);
      }
    }
    carts.push({ cart, options });
  }
  return carts;
}

export function compareAllocation(seed = 101, cap = 5_000) {
  let feasible = 0;
  let greedySplits = 0;
  let optimizedSplits = 0;
  let greedyDistance = 0;
  let optimizedDistance = 0;
  let capHits = 0;
  let fourNodeCases = 0;
  let fourNodeCapHits = 0;
  const elapsed: number[] = [];
  for (const { cart, options } of allocationFixtures(seed)) {
    const baseline = independentGreedy(cart, options);
    const start = performance.now();
    const choice = allocate(cart, options, cap);
    elapsed.push(performance.now() - start);
    assert.equal(Boolean(choice), Boolean(baseline));
    if (!choice || !baseline) continue;
    feasible++;
    greedySplits += Number(baseline.nodes.length > 1);
    optimizedSplits += Number(choice.nodeIds.length > 1);
    greedyDistance += baseline.distance;
    optimizedDistance += choice.totalDistanceMeters;
    assert(choice.nodeIds.length <= baseline.nodes.length);
    capHits += Number(choice.cutoff !== null);
    if (choice.nodeIds.length >= 4) {
      fourNodeCases++;
      fourNodeCapHits += Number(choice.cutoff !== null);
    }
  }
  elapsed.sort((a, b) => a - b);
  assert(feasible > 0 && optimizedSplits < greedySplits, 'The allocator must improve the frozen split rate');
  return {
    seed, cap, feasible, greedySplits, optimizedSplits, greedyDistance, optimizedDistance,
    capHits, capHitRate: capHits / feasible, fourNodeCases, fourNodeCapHits,
    p95Ms: elapsed[Math.ceil(elapsed.length * 0.95) - 1],
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const seed = Number(process.argv.find((arg) => arg.startsWith('--seed='))?.slice(7) ?? 101);
  for (const cap of [1_000, 5_000, 10_000]) console.log(JSON.stringify(compareAllocation(seed, cap)));
}
