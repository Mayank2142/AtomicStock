import { setTimeout } from 'node:timers/promises';
import { checkoutApi, startCheckoutWorker } from './checkout.js';
import { connect } from './db.js';
import { listen, service } from './http.js';
import { paymentClient } from './payment.js';
import { readCatalog } from './pricing.js';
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
app.get('/storefront-config', async (_request, reply) => {
  const apiKey = process.env.FIREBASE_WEB_API_KEY;
  const authDomain = process.env.FIREBASE_AUTH_DOMAIN;
  const projectId = process.env.FIREBASE_PROJECT_ID;
  const appId = process.env.FIREBASE_WEB_APP_ID;
  const emulator = process.env.FIREBASE_AUTH_EMULATOR === '1';
  const firebase = emulator ? {
    apiKey: 'demo-atomicstock', projectId: 'demo-atomicstock', emulator: true,
  } : apiKey && authDomain && projectId && appId ? {
    apiKey, authDomain, projectId, appId,
  } : null;
  const maps = process.env.GOOGLE_MAPS_BROWSER_KEY ? {
    key: process.env.GOOGLE_MAPS_BROWSER_KEY,
    mapId: process.env.GOOGLE_MAPS_MAP_ID || 'DEMO_MAP_ID',
  } : null;
  reply.header('Cache-Control', 'no-store');
  return { firebase, maps };
});
app.get('/catalog', () => readCatalog(pool));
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
