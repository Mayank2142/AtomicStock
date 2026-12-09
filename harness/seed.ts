import { connect, transaction } from '../backend/src/db.js';
import { demoPriceMultiplier } from '../backend/src/pricing.js';
import { fixture } from './fixtures.js';

const seed = Number(process.argv.find((arg) => arg.startsWith('--seed='))?.slice(7) ?? 101);
const bootstrap = process.argv.includes('--if-empty');
const data = fixture(seed);
const pool = connect();
try {
  const installed = await transaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(37150802)');
    const saved = await client.query<{ seed: string; checksum: string }>('SELECT seed, checksum FROM seed_manifest');
    if (saved.rowCount) {
      if (bootstrap) return fixture(Number(saved.rows[0].seed));
      if (saved.rows[0].checksum !== data.checksum) {
        throw new Error('A different seed is already installed. Use a fresh test database.');
      }
      return data;
    }
    await client.query(`
      INSERT INTO skus SELECT sku_id, unit_price * $2::integer FROM jsonb_to_recordset($1::jsonb)
        AS item(sku_id text, unit_price integer)
    `, [JSON.stringify(data.skus), demoPriceMultiplier]);
    await client.query(`
      INSERT INTO fulfilment_nodes SELECT * FROM jsonb_to_recordset($1::jsonb)
        AS item(node_id text, latitude double precision, longitude double precision)
    `, [JSON.stringify(data.nodes)]);
    await client.query(`
      INSERT INTO stock (sku_id, node_id, initial, safety_stock, available)
      SELECT sku_id, node_id, initial, safety_stock, initial
      FROM jsonb_to_recordset($1::jsonb) AS item(sku_id text, node_id text, initial integer, safety_stock integer)
    `, [JSON.stringify(data.stock)]);
    await client.query('INSERT INTO seed_manifest VALUES (true, $1, $2)', [seed, data.checksum]);
    return data;
  });
  const physical = installed.stock.reduce((total, row) => total + row.initial, 0);
  const sellable = installed.stock.reduce((total, row) => total + Math.max(row.initial - row.safety_stock, 0), 0);
  console.log(JSON.stringify({ seed: installed.seed, checksum: installed.checksum, physical, sellable }));
} finally {
  await pool.end();
}
