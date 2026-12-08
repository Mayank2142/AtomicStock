import { createHash } from 'node:crypto';

export function fixture(seed: number) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffff_ffff) {
    throw new Error('Seed must be a nonnegative 32-bit integer');
  }
  let state = seed;
  function next(max: number): number {
    state = (Math.imul(1_664_525, state) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * max);
  }

  const skus = Array.from({ length: 50 }, (_, index) => ({
    sku_id: `SKU-${String(index + 1).padStart(2, '0')}`,
    unit_price: 500 + next(12_000),
  }));
  const nodes = Array.from({ length: 205 }, (_, index) => ({
    node_id: index < 5
      ? `WH-${String(index + 1).padStart(2, '0')}`
      : `ST-${String(index - 4).padStart(3, '0')}`,
    latitude: 12 + next(20_001) / 10_000,
    longitude: 76 + next(20_001) / 10_000,
  }));

  const quantities = new Map<string, { sku_id: string; node_id: string; initial: number }>();
  for (let unit = 0; unit < 1_200; unit++) {
    const { sku_id } = skus[next(skus.length)];
    const { node_id } = nodes[next(nodes.length)];
    const key = `${sku_id}:${node_id}`;
    const stock = quantities.get(key);
    if (stock) stock.initial++;
    else quantities.set(key, { sku_id, node_id, initial: 1 });
  }
  const stock = [...quantities.entries()].sort(([left], [right]) => left.localeCompare(right))
    .map(([, row], index) => ({ ...row, safety_stock: index % 13 === 0 ? 2 : 0 }));
  const data = { seed, nodes, skus, stock };
  return { ...data, checksum: createHash('sha256').update(JSON.stringify(data)).digest('hex') };
}
