import { pathToFileURL } from 'node:url';
import type { Pool } from 'pg';
import { connect } from '../src/db.js';

export interface InventoryViolation {
  sku_id: string;
  node_id: string;
  reserved: number | null;
  held: string | null;
}

export async function inventoryViolations(pool: Pool): Promise<InventoryViolation[]> {
  const { rows } = await pool.query<InventoryViolation>(`
    WITH active_holds AS (
      SELECT line.sku_id, line.node_id, sum(line.qty) AS held
      FROM reservation_lines line JOIN reservations r ON r.id = line.reservation_id
      WHERE r.status IN ('HELD', 'CONFIRMING')
      GROUP BY line.sku_id, line.node_id
    )
    SELECT sku_id, node_id, s.reserved, h.held
    FROM stock s FULL JOIN active_holds h USING (sku_id, node_id)
    WHERE s.sku_id IS NULL OR s.reserved <> coalesce(h.held, 0)
       OR s.available::bigint + s.reserved + s.sold <> s.initial
       OR s.available < least(s.initial, s.safety_stock) OR s.reserved < 0 OR s.sold < 0
    ORDER BY sku_id, node_id
  `);
  return rows;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const pool = connect();
  try {
    const violations = await inventoryViolations(pool);
    console.log(JSON.stringify({ valid: violations.length === 0, violations }));
    if (violations.length) process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
