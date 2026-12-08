import { connect } from '../../src/db.js';
import { listen, service } from '../../src/http.js';

const pool = connect(undefined, 8);
const app = service(process.env.APP_ID ?? 'payment', async () => {
  await pool.query('SELECT 1');
  return true;
});
app.addHook('onClose', async () => pool.end());
await listen(app);
