import { connect } from './db.js';
import { listen, service } from './http.js';
import { reservationApi, startReaper } from './reservations.js';

const pool = connect();
const app = service(process.env.APP_ID ?? 'atomicstock', async () => {
  const result = await pool.query<{ ready: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE name = '002_reservations.sql') AS ready",
  );
  return result.rows[0].ready;
});
const workerPool = connect(undefined, 4);
reservationApi(app, pool);
const stopReaper = startReaper(app, workerPool);
app.addHook('onClose', async () => {
  await stopReaper();
  await Promise.all([pool.end(), workerPool.end()]);
});
await listen(app);
