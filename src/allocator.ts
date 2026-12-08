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
  effective_floor: number;
  latitude: number;
  longitude: number;
}

interface Plan {
  slices: StockSlice[];
  nodeIds: string[];
  totalDistanceMeters: number;
}

export interface Allocation extends Plan {
  strategy: 'bounded-node-search';
  optimal: boolean;
  statesVisited: number;
  cutoff: 'STATE_CAP' | null;
  greedy: Omit<Plan, 'slices'>;
  heldCapacity: (StockSlice & { sellableAtHold: number; safetyFloor: number })[];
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

interface Candidate {
  id: string;
  distance: number;
  capacities: number[];
}

function comparePlans(left: Plan, right: Plan): number {
  const rank = left.nodeIds.length - right.nodeIds.length || left.totalDistanceMeters - right.totalDistanceMeters;
  if (rank) return rank;
  for (let i = 0; i < left.nodeIds.length; i++) {
    const id = compareText(left.nodeIds[i], right.nodeIds[i]);
    if (id) return id;
  }
  return 0;
}

export function allocate(cart: Cart, options: StockOption[], stateCap = 5_000): Allocation | undefined {
  const indexBySku = new Map(cart.lines.map((line, index) => [line.skuId, index]));
  const byNode = new Map<string, Candidate>();
  for (const item of options) {
    const itemIndex = indexBySku.get(item.sku_id);
    if (itemIndex === undefined || item.sellable <= 0) continue;
    let node = byNode.get(item.node_id);
    if (!node) {
      node = {
        id: item.node_id,
        distance: distanceMeters(item.latitude, item.longitude, cart.destination),
        capacities: cart.lines.map(() => 0),
      };
      byNode.set(item.node_id, node);
    }
    node.capacities[itemIndex] = item.sellable;
  }
  const candidates = [...byNode.values()].sort((a, b) => a.distance - b.distance || compareText(a.id, b.id));
  const needed = cart.lines.map((line) => line.qty);

  function materialize(nodes: Candidate[]): Plan | undefined {
    const slices: StockSlice[] = [];
    const used = new Set<Candidate>();
    for (const [index, line] of cart.lines.entries()) {
      let remaining = line.qty;
      for (const node of nodes) {
        const qty = Math.min(remaining, node.capacities[index]);
        if (qty > 0) {
          slices.push({ skuId: line.skuId, nodeId: node.id, qty });
          used.add(node);
          remaining -= qty;
        }
        if (!remaining) break;
      }
      if (remaining) return;
    }
    return {
      slices: slices.sort(compareSlices),
      nodeIds: [...used].map((node) => node.id).sort(compareText),
      totalDistanceMeters: [...used].reduce((total, node) => total + node.distance, 0),
    };
  }

  const greedy = materialize(candidates);
  if (!greedy) return;
  let best = greedy;
  let statesVisited = 0;
  let cutoff = false;

  const single = candidates.find((node) => needed.every((qty, i) => node.capacities[i] >= qty));
  if (single) {
    best = materialize([single])!;
  } else {
    const suffix = Array.from({ length: candidates.length + 1 }, () => needed.map(() => 0));
    const suffixBreadth = Array<number>(candidates.length + 1).fill(0);
    const distancePrefix = [0];
    for (const node of candidates) distancePrefix.push(distancePrefix.at(-1)! + node.distance);
    for (let i = candidates.length - 1; i >= 0; i--) {
      suffix[i] = suffix[i + 1].map((qty, j) => qty + candidates[i].capacities[j]);
      suffixBreadth[i] = Math.max(suffixBreadth[i + 1], candidates[i].capacities.filter((qty) => qty > 0).length);
    }
    const selected: Candidate[] = [];
    let found = false;

    function search(start: number, slots: number, remaining: number[], distance: number): void {
      if (statesVisited >= stateCap) {
        cutoff = true;
        return;
      }
      statesVisited++;
      if (remaining.every((qty) => qty === 0)) {
        const feasible = materialize(selected)!;
        if (comparePlans(feasible, best) < 0) best = feasible;
        found = true;
        return;
      }
      if (slots === 0 || candidates.length - start < slots
        || remaining.some((qty, index) => qty > suffix[start][index])
        || remaining.filter((qty) => qty > 0).length > slots * suffixBreadth[start]) return;
      // Smaller cardinalities have already been ruled out. Every node in a feasible subset of this size ships.
      const distanceFloor = distance + distancePrefix[start + slots] - distancePrefix[start];
      if (best.nodeIds.length === selected.length + slots && distanceFloor > best.totalDistanceMeters) return;
      for (let i = start; i <= candidates.length - slots && !cutoff; i++) {
        const node = candidates[i];
        selected.push(node);
        search(i + 1, slots - 1, remaining.map((qty, j) => Math.max(0, qty - node.capacities[j])),
          distance + node.distance);
        selected.pop();
      }
    }

    for (let size = 2; size <= best.nodeIds.length && !found && !cutoff; size++) {
      search(0, size, needed, 0);
    }
  }

  const heldCapacity = best.slices.map((slice) => {
    const stock = options.find((row) => row.node_id === slice.nodeId && row.sku_id === slice.skuId)!;
    return { ...slice, sellableAtHold: stock.sellable, safetyFloor: stock.effective_floor };
  });
  return {
    ...best, strategy: 'bounded-node-search', optimal: !cutoff,
    statesVisited, cutoff: cutoff ? 'STATE_CAP' : null,
    greedy: { nodeIds: greedy.nodeIds, totalDistanceMeters: greedy.totalDistanceMeters },
    heldCapacity,
  };
}
