import { connect } from '../../backend/src/db.js';
import { listen } from '../../backend/src/http.js';
import { migrate } from '../../backend/src/migrate.js';
import { mockPayment } from './service.js';

const pool = connect(undefined, 8);
await migrate(pool, 'database/payment-migrations');
const forced = process.env.ATOMICSTOCK_FORCE_CHARGE === '1';
const app = mockPayment(pool, process.env.APP_ID, forced ? () => 'charge' : undefined);
app.addHook('onClose', async () => pool.end());
await listen(app);
