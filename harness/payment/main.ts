import { connect } from '../../src/db.js';
import { listen } from '../../src/http.js';
import { migrate } from '../../src/migrate.js';
import { mockPayment } from './service.js';

const pool = connect(undefined, 8);
await migrate(pool, 'harness/payment/migrations');
const app = mockPayment(pool, process.env.APP_ID);
app.addHook('onClose', async () => pool.end());
await listen(app);
