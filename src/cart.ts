export interface Cart {
  lines: { skuId: string; qty: number }[];
  destination: { lat: number; lon: number };
}

export function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function object(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

export function parseCart(value: unknown): Cart | undefined {
  const cart = object(value);
  if (!Array.isArray(cart?.lines) || cart.lines.length < 1 || cart.lines.length > 50) return;
  const destination = object(cart.destination);
  const { lat, lon } = destination ?? {};
  if (
    typeof lat !== 'number' || !Number.isFinite(lat) || Math.abs(lat) > 90
    || typeof lon !== 'number' || !Number.isFinite(lon) || Math.abs(lon) > 180
  ) return;

  let total = 0;
  const quantities = new Map<string, number>();
  for (const raw of cart.lines as unknown[]) {
    const { skuId, qty } = object(raw) ?? {};
    if (
      typeof skuId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(skuId)
      || typeof qty !== 'number' || !Number.isInteger(qty) || qty < 1 || qty > 500
    ) return;
    const merged = (quantities.get(skuId) ?? 0) + qty;
    total += qty;
    if (merged > 500 || total > 2_000) return;
    quantities.set(skuId, merged);
  }
  const lines = [...quantities.entries()].sort(([left], [right]) => compareText(left, right))
    .map(([skuId, qty]) => ({ skuId, qty }));
  return { lines, destination: { lat, lon } };
}
