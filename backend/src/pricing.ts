import type { Pool } from 'pg';

export const catalogCurrency = 'INR';
export const demoPriceMultiplier = 20;

export async function readCatalog(pool: Pool) {
  const { rows } = await pool.query<{ skuId: string; unitPrice: number; sellable: number }>(`
    SELECT s.sku_id AS "skuId", s.unit_price AS "unitPrice",
           coalesce(sum(t.available - least(t.initial, t.safety_stock)), 0)::double precision AS sellable
    FROM skus s LEFT JOIN stock t ON t.sku_id = s.sku_id
    GROUP BY s.sku_id, s.unit_price ORDER BY s.sku_id
  `);
  return { currency: catalogCurrency, items: rows };
}
