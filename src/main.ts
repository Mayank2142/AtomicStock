import { setTimeout } from 'node:timers/promises';
import { checkoutApi, startCheckoutWorker } from './checkout.js';
import { connect } from './db.js';
import { listen, service } from './http.js';
import { paymentClient } from './payment.js';
import { catalogCurrency } from './pricing.js';
import { reservationApi, startReaper } from './reservations.js';

const pool = connect();
const owner = process.env.APP_ID ?? 'atomicstock';
const app = service(owner, async () => {
  const result = await pool.query<{ ready: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE name = '004_inr_catalog.sql') AS ready",
  );
  return result.rows[0].ready;
});
const workerPool = connect(undefined, 4);
app.get('/catalog', async () => {
  const { rows } = await pool.query(`
    SELECT s.sku_id AS "skuId", s.unit_price AS "unitPrice",
           coalesce(sum(t.available - least(t.initial, t.safety_stock)), 0)::integer AS sellable
    FROM skus s LEFT JOIN stock t ON t.sku_id = s.sku_id
    GROUP BY s.sku_id, s.unit_price ORDER BY s.sku_id
  `);
  return { currency: catalogCurrency, items: rows };
});
reservationApi(app, pool);
const options = {
  owner,
  payment: paymentClient(process.env.PAYMENT_URL ?? 'http://payment:3000'),
  afterDebit: async (orderId: string, key: string) => {
    if (key === process.env.ATOMICSTOCK_PAUSE_KEY) {
      app.log.info({ orderId, key }, 'post-charge-failpoint');
      await setTimeout(15_000);
    }
  },
};
checkoutApi(app, pool, options);
const stopReaper = startReaper(app, workerPool);
const stopCheckout = startCheckoutWorker(app, workerPool, options);
const poolSamples = process.env.ATOMICSTOCK_SAMPLE_POOL === '1' ? setInterval(() => {
  app.log.info({ replica: owner, waiting: pool.waitingCount }, 'db-pool-sample');
}, 250) : undefined;
poolSamples?.unref();
app.addHook('onClose', async () => {
  clearInterval(poolSamples);
  await Promise.all([stopReaper(), stopCheckout()]);
  await Promise.all([pool.end(), workerPool.end()]);
});
await listen(app);
