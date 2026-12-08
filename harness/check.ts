import { pathToFileURL } from 'node:url';
import type { Pool } from 'pg';
import { connect } from '../src/db.js';

export interface InventoryViolation {
  sku_id: string;
  node_id: string;
  reserved: number | null;
  held: string | null;
  sold: number | null;
  shipped: string | null;
}

export async function inventoryViolations(pool: Pool): Promise<InventoryViolation[]> {
  const { rows } = await pool.query<InventoryViolation>(`
    WITH active_holds AS (
      SELECT line.sku_id, line.node_id, sum(line.qty) AS held
      FROM reservation_lines line JOIN reservations r ON r.id = line.reservation_id
      WHERE r.status IN ('HELD', 'CONFIRMING')
      GROUP BY line.sku_id, line.node_id
    ), shipped_units AS (
      SELECT sku_id, node_id, sum(qty) AS shipped
      FROM shipment_lines GROUP BY sku_id, node_id
    )
    SELECT sku_id, node_id, s.reserved, h.held, s.sold, t.shipped
    FROM stock s FULL JOIN active_holds h USING (sku_id, node_id)
    FULL JOIN shipped_units t USING (sku_id, node_id)
    WHERE s.sku_id IS NULL OR s.reserved <> coalesce(h.held, 0)
       OR s.sold <> coalesce(t.shipped, 0)
       OR s.available::bigint + s.reserved + s.sold <> s.initial
       OR s.available < least(s.initial, s.safety_stock) OR s.reserved < 0 OR s.sold < 0
    ORDER BY sku_id, node_id
  `);
  return rows;
}

export async function settledViolations(app: Pool, payment: Pool): Promise<string[]> {
  const [orders, ledger, mismatchedLines] = await Promise.all([
    app.query<{ id: string; status: string; amount: number; currency: string }>(`
      SELECT o.id, o.status, r.amount, r.currency
      FROM orders o JOIN reservations r ON r.id = o.reservation_id
    `),
    payment.query<{ payment_id: string; kind: 'DEBIT' | 'REFUND'; amount: number; currency: string }>(
      'SELECT payment_id, kind, amount, currency FROM ledger',
    ),
    app.query<{ order_id: string }>(`
      WITH expected AS (
        SELECT o.id AS order_id, l.node_id, l.sku_id, l.qty
        FROM orders o JOIN reservation_lines l ON l.reservation_id = o.reservation_id
        WHERE o.status = 'CONFIRMED'
      )
      SELECT order_id FROM expected e FULL JOIN shipment_lines l USING (order_id, node_id, sku_id)
      WHERE e.qty IS DISTINCT FROM l.qty
      UNION
      SELECT s.order_id FROM shipments s LEFT JOIN shipment_lines l USING (order_id, node_id)
      WHERE l.order_id IS NULL
    `),
  ]);
  const failures = mismatchedLines.rows.map(({ order_id }) => `Shipment mismatch for ${order_id}`);
  const money = new Map<string, typeof ledger.rows>();
  for (const entry of ledger.rows) {
    const entries = money.get(entry.payment_id) ?? [];
    entries.push(entry);
    money.set(entry.payment_id, entries);
  }
  for (const order of orders.rows) {
    const entries = money.get(order.id) ?? [];
    money.delete(order.id);
    const debit = entries.find(({ kind }) => kind === 'DEBIT');
    const refund = entries.find(({ kind }) => kind === 'REFUND');
    if (entries.some((entry) => entry.amount !== order.amount || entry.currency !== order.currency)) {
      failures.push(`Payment amount or currency mismatch for ${order.id}`);
    }
    if (order.status === 'CONFIRMED') {
      if (!debit || refund) failures.push(`Confirmed order lacks one net debit for ${order.id}`);
    } else if (!['PAYMENT_DECLINED', 'FAILED_VOIDED'].includes(order.status)) {
      failures.push(`Unsettled order ${order.id}: ${order.status}`);
    } else if (Boolean(debit) !== Boolean(refund)) {
      failures.push(`Failed order has unbalanced payment entries for ${order.id}`);
    }
  }
  for (const id of money.keys()) failures.push(`Payment has no order: ${id}`);
  return failures;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const pool = connect();
  try {
    const violations: (InventoryViolation | string)[] = await inventoryViolations(pool);
    if (process.env.PAYMENT_DATABASE_URL) {
      const ledgerPool = connect(process.env.PAYMENT_DATABASE_URL);
      try {
        violations.push(...await settledViolations(pool, ledgerPool));
      } finally {
        await ledgerPool.end();
      }
    }
    console.log(JSON.stringify({ valid: violations.length === 0, violations }));
    if (violations.length) process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
