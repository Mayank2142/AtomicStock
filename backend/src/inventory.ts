import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { allocate, compareSlices, type StockOption, type StockSlice } from './allocator.js';
import type { Cart } from './cart.js';
import { response, type StoredResponse } from './idempotency.js';
import { maxPaymentAmount } from './payment.js';
import { catalogCurrency } from './pricing.js';

export class StockChanged extends Error {}

interface Hold {
  id: string;
  expiresAt: Date;
  amount: number;
  currency: string;
}

export function aggregateSlices(lines: StockSlice[]): StockSlice[] {
  const groups = new Map<string, StockSlice>();
  for (const line of lines) {
    const key = JSON.stringify([line.skuId, line.nodeId]);
    const group = groups.get(key);
    if (group) group.qty += line.qty;
    else groups.set(key, { ...line });
  }
  return [...groups.values()].sort(compareSlices);
}

export async function changeStock(
  client: PoolClient,
  slices: StockSlice[],
  kind: 'hold' | 'release' | 'sell',
): Promise<void> {
  const mutation = {
    hold: 'available = available - $3, reserved = reserved + $3',
    release: 'available = available + $3, reserved = reserved - $3',
    sell: 'sold = sold + $3, reserved = reserved - $3',
  }[kind];
  const guard = kind === 'hold' ? 'available - LEAST(initial, safety_stock) >= $3' : 'reserved >= $3';
  for (const slice of aggregateSlices(slices)) {
    const updated = await client.query(`
      UPDATE stock SET ${mutation}
      WHERE sku_id = $1 AND node_id = $2 AND ${guard}
    `, [slice.skuId, slice.nodeId, slice.qty]);
    if (updated.rowCount !== 1) {
      if (kind === 'hold') throw new StockChanged();
      throw new Error('Held stock does not match inventory counters');
    }
  }
}

export async function createHold(
  client: PoolClient,
  cart: Cart,
  ttlMs: number,
  status: 'HELD' | 'CONFIRMING',
  contentionExhausted: boolean,
): Promise<{ hold: Hold } | { result: StoredResponse }> {
  const ids = cart.lines.map((line) => line.skuId);
  const pricing = await client.query<{ sku_id: string; unit_price: number }>(
    'SELECT sku_id, unit_price FROM skus WHERE sku_id = ANY($1::text[])', [ids],
  );
  if (pricing.rowCount !== ids.length) return { result: response(422, { code: 'UNKNOWN_SKU' }) };
  const prices = new Map(pricing.rows.map((row) => [row.sku_id, row.unit_price]));
  const amount = cart.lines.reduce((sum, line) => sum + prices.get(line.skuId)! * line.qty, 0);
  if (amount > maxPaymentAmount) return { result: response(422, { code: 'AMOUNT_LIMIT' }) };
  const { rows } = await client.query<StockOption>(`
    SELECT stock.sku_id, stock.node_id, latitude, longitude,
           available - LEAST(initial, safety_stock) AS sellable,
           LEAST(initial, safety_stock) AS effective_floor
    FROM stock JOIN fulfilment_nodes USING (node_id)
    WHERE sku_id = ANY($1::text[]) AND available > LEAST(initial, safety_stock)
  `, [ids]);
  const allocation = allocate(cart, rows);
  if (!allocation) return { result: response(409, { code: 'OUT_OF_STOCK' }) };
  if (contentionExhausted) return { result: response(503, { code: 'INVENTORY_BUSY' }) };
  await changeStock(client, allocation.slices, 'hold');
  const id = randomUUID();
  const currency = catalogCurrency;
  const { rows: [reservation] } = await client.query<{ expires_at: Date }>(`
    INSERT INTO reservations (id, status, expires_at, cart, amount, currency, allocation)
    VALUES ($1, $2, clock_timestamp() + $3::integer * interval '1 millisecond', $4, $5, $6, $7)
    RETURNING expires_at
  `, [id, status, ttlMs, JSON.stringify(cart), amount, currency, JSON.stringify(allocation)]);
  await client.query(`
    INSERT INTO reservation_lines (reservation_id, sku_id, node_id, qty)
    SELECT $1, item."skuId", item."nodeId", item.qty
    FROM jsonb_to_recordset($2::jsonb) AS item("skuId" text, "nodeId" text, qty integer)
  `, [id, JSON.stringify(allocation.slices)]);
  return { hold: { id, expiresAt: reservation.expires_at, amount, currency } };
}

export async function heldSlices(client: PoolClient, ids: string[]): Promise<StockSlice[]> {
  const { rows } = await client.query<StockSlice>(`
    SELECT sku_id AS "skuId", node_id AS "nodeId", qty
    FROM reservation_lines WHERE reservation_id = ANY($1::uuid[])
  `, [ids]);
  return rows;
}

export async function claimReservation(
  client: PoolClient,
  id: string,
): Promise<{ hold: Hold } | { result: StoredResponse }> {
  const locked = await client.query<{ status: string }>(
    'SELECT status FROM reservations WHERE id = $1 FOR UPDATE', [id],
  );
  const current = locked.rows[0]?.status;
  if (current === 'EXPIRED') return { result: response(409, { code: 'RESERVATION_EXPIRED' }) };
  if (current !== 'HELD') return { result: response(409, { code: 'RESERVATION_UNAVAILABLE' }) };
  const { rows: [hold] } = await client.query<Hold>(`
    UPDATE reservations SET status = 'CONFIRMING'
    WHERE id = $1 AND expires_at > clock_timestamp()
    RETURNING id, expires_at AS "expiresAt", amount, currency
  `, [id]);
  if (!hold) return { result: response(409, { code: 'RESERVATION_EXPIRED' }) };
  return { hold };
}
