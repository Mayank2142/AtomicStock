import { compareText, type Cart } from './cart.js';

export interface StockSlice {
  skuId: string;
  nodeId: string;
  qty: number;
}

export interface StockOption {
  sku_id: string;
  node_id: string;
  sellable: number;
  latitude: number;
  longitude: number;
}

export interface Allocation {
  slices: StockSlice[];
  nodeIds: string[];
  totalDistanceMeters: number;
}

export function compareSlices(left: StockSlice, right: StockSlice): number {
  return compareText(left.skuId, right.skuId) || compareText(left.nodeId, right.nodeId);
}

function distanceMeters(lat: number, lon: number, target: Cart['destination']): number {
  const rad = Math.PI / 180;
  const a = Math.sin((lat - target.lat) * rad / 2) ** 2
    + Math.cos(lat * rad) * Math.cos(target.lat * rad)
      * Math.sin((lon - target.lon) * rad / 2) ** 2;
  return Math.round(12_742_000 * Math.asin(Math.sqrt(Math.min(1, a))));
}

export function allocate(cart: Cart, options: StockOption[]): Allocation | undefined {
  const distances = new Map<string, number>();
  for (const item of options) {
    if (!distances.has(item.node_id)) {
      distances.set(item.node_id, distanceMeters(item.latitude, item.longitude, cart.destination));
    }
  }
  const slices: StockSlice[] = [];
  for (const line of cart.lines) {
    let remaining = line.qty;
    const candidates = options.filter((item) => item.sku_id === line.skuId)
      .sort((left, right) => distances.get(left.node_id)! - distances.get(right.node_id)!
        || compareText(left.node_id, right.node_id));
    for (const item of candidates) {
      const qty = Math.min(remaining, item.sellable);
      if (qty > 0) slices.push({ skuId: line.skuId, nodeId: item.node_id, qty });
      remaining -= qty;
      if (remaining === 0) break;
    }
    if (remaining > 0) return;
  }
  const nodeIds = [...new Set(slices.map((slice) => slice.nodeId))].sort(compareText);
  return {
    slices: slices.sort(compareSlices),
    nodeIds,
    totalDistanceMeters: nodeIds.reduce((sum, id) => sum + distances.get(id)!, 0),
  };
}
