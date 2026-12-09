import { describe, expect, it } from 'vitest';
import { compareAllocation, referenceDistance } from '../harness/allocation.js';
import { allocate, type StockOption } from '../backend/src/allocator.js';
import type { Cart } from '../backend/src/cart.js';

const destination = { lat: 0, lon: 0 };

function oracle(cart: Cart, options: StockOption[]): string[] | undefined {
  const ids = [...new Set(options.map((row) => row.node_id))].sort();
  const feasible = [];
  for (let mask = 1; mask < 2 ** ids.length; mask++) {
    const subset = ids.filter((_, index) => mask & (1 << index));
    if (cart.lines.some((line) => options
      .filter((row) => row.sku_id === line.skuId && subset.includes(row.node_id))
      .reduce((sum, row) => sum + row.sellable, 0) < line.qty)) continue;
    const meters = subset.reduce((sum, node) => sum
      + referenceDistance(options.find((row) => row.node_id === node)!, cart.destination), 0);
    feasible.push({ subset, meters });
  }
  return feasible.sort((left, right) => left.subset.length - right.subset.length
    || left.meters - right.meters || left.subset.join(',').localeCompare(right.subset.join(',')))[0]?.subset;
}

function stock(sku: string, node: string, sellable: number, distance = 1): StockOption {
  return {
    sku_id: sku, node_id: node, sellable, effective_floor: 1,
    latitude: distance, longitude: 0,
  };
}

describe('bounded allocation', () => {
  it('matches an independent exhaustive subset oracle on small capacity profiles', () => {
    const cart = { destination, lines: [{ skuId: 'A', qty: 3 }, { skuId: 'B', qty: 2 }] };
    for (let seed = 0; seed < 64; seed++) {
      const rows = Array.from({ length: 5 }, (_, index) => [
        stock('A', `N${index}`, (seed >>> index) % 3, index % 2),
        stock('B', `N${index}`, (seed >>> (5 - index)) % 3, index % 2),
      ]).flat();
      const choice = allocate(cart, rows, 10_000);
      const expected = oracle(cart, rows);
      expect(choice?.nodeIds).toEqual(expected);
      if (choice) expect(choice.optimal).toBe(true);
    }
  });

  it('keeps a feasible incumbent at the cap, including additive stock at similar nodes', () => {
    const cart = { destination, lines: [{ skuId: 'A', qty: 3 }] };
    const rows = [stock('A', 'N1', 2), stock('A', 'N2', 2)];
    expect(allocate(cart, rows, 1)).toMatchObject({
      nodeIds: ['N1', 'N2'], cutoff: 'STATE_CAP', optimal: false, statesVisited: 1,
    });
  });

  it('ships fewer split orders than the independent greedy baseline', () => {
    expect(compareAllocation()).toMatchObject({ feasible: 60, greedySplits: 60, optimizedSplits: 20 });
  });

  it('selects the single W2 shipment in the worked example', () => {
    const cart = { destination, lines: ['A', 'B', 'C'].map((skuId) => ({ skuId, qty: 1 })) };
    const options = [
      stock('A', 'W1', 1, 0.09), stock('B', 'W1', 1, 0.09), stock('C', 'S7', 1, 0.045),
      ...cart.lines.map(({ skuId }) => stock(skuId, 'W2', 1, 0.36)),
    ];
    expect(allocate(cart, options)).toMatchObject({
      nodeIds: ['W2'], optimal: true, greedy: { nodeIds: ['S7', 'W1'] },
    });
  });
});
