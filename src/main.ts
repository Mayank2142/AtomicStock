import { connect } from './db.js';
import { listen, service } from './http.js';

const pool = connect();
const app = service(process.env.APP_ID ?? 'atomicstock', async () => {
  const result = await pool.query<{ ready: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE name = '001_inventory.sql') AS ready",
  );
  return result.rows[0].ready;
});
app.addHook('onClose', async () => pool.end());
await listen(app);
