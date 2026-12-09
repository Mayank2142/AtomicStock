import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { inventoryViolations } from '../harness/check.js';
import { connect, transaction } from '../backend/src/db.js';
import { service } from '../backend/src/http.js';
import { admitKey, fingerprint } from '../backend/src/idempotency.js';
import { changeStock, claimReservation, StockChanged } from '../backend/src/inventory.js';
import { migrate } from '../backend/src/migrate.js';
import { readCatalog } from '../backend/src/pricing.js';
import { reapExpired, reservationApi, startReaper } from '../backend/src/reservations.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const schema = `reservation_test_${randomBytes(6).toString('hex')}`;
const cart = (skuId: string, qty = 1) => ({ lines: [{ skuId, qty }], destination: { lat: 0, lon: 0 } });

describe.runIf(Boolean(databaseUrl))('reservations across two PostgreSQL-backed replicas', () => {
  let admin: Pool;
  let first: Pool;
  let second: Pool;
  let app1: FastifyInstance;
  let app2: FastifyInstance;

  function post(app: FastifyInstance, key: string, value = cart('A')) {
    return app.inject({
      method: 'POST', url: '/reservations', headers: { 'idempotency-key': key }, payload: { cart: value },
    });
  }

  async function available(skuId: string): Promise<number> {
    const { rows: [stock] } = await first.query<{ available: number }>(
      'SELECT available FROM stock WHERE sku_id = $1', [skuId],
    );
    return stock.available;
  }

  beforeAll(async () => {
    admin = connect(databaseUrl, 2);
    await admin.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(databaseUrl!);
    url.searchParams.set('options', `-csearch_path=${schema}`);
    first = connect(url.href, 4);
    second = connect(url.href, 4);
    await migrate(first);
    app1 = service('test-1', async () => true);
    app2 = service('test-2', async () => true);
    reservationApi(app1, first);
    reservationApi(app2, second);
  });

  beforeEach(async () => {
    await first.query(`
      TRUNCATE shipment_lines, shipments, orders, idempotency_keys, reservation_lines, reservations,
        stock, skus, fulfilment_nodes;
      INSERT INTO skus VALUES ('A', 10), ('B', 25), ('LOW', 20);
      INSERT INTO fulfilment_nodes VALUES ('N', 0, 0);
      INSERT INTO stock (sku_id, node_id, initial, safety_stock, available)
      VALUES ('A', 'N', 1, 0, 1), ('B', 'N', 3, 0, 3), ('LOW', 'N', 2, 3, 2);
    `);
  });

  afterAll(async () => {
    await Promise.all([app1?.close(), app2?.close()]);
    await Promise.all([first?.end(), second?.end()]);
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  });

  it('holds the last unit once across replicas and replays the same bytes', async () => {
    const results = await Promise.all([post(app1, 'one'), post(app2, 'two')]);
    expect(results.map((result) => result.statusCode).sort()).toEqual([201, 409]);
    const winner = results[0].statusCode === 201 ? 0 : 1;
    expect((await post(app2, winner === 0 ? 'one' : 'two')).rawPayload)
      .toEqual(results[winner].rawPayload);
    expect(await available('A')).toBe(0);
    expect(await inventoryViolations(first)).toEqual([]);
  });

  it('replays merged and reordered carts but rejects a conflicting cart on the same key', async () => {
    const original = { ...cart('B'), lines: [{ skuId: 'B', qty: 1 }, { skuId: 'A', qty: 1 }, { skuId: 'B', qty: 1 }] };
    const held = await post(app1, 'normalized-cart', original);
    expect(held.statusCode).toBe(201);
    const equivalent = { ...original, lines: [{ skuId: 'A', qty: 1 }, { skuId: 'B', qty: 2 }] };
    expect((await post(app2, 'normalized-cart', equivalent)).rawPayload).toEqual(held.rawPayload);
    const conflict = await post(app2, 'normalized-cart', cart('B', 2));
    expect(conflict.statusCode).toBe(422);
    expect(conflict.json()).toEqual({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await available('B')).toBe(1);
    expect(await inventoryViolations(first)).toEqual([]);
  });

  it('rejects overflowing order totals even when stock is scarce and accepts the exact limit', async () => {
    await first.query("UPDATE skus SET unit_price = 2147483647 WHERE sku_id = 'A'");
    const oversized = await post(app1, 'over-limit', cart('A', 2));
    expect(oversized.statusCode).toBe(422);
    expect(oversized.json()).toEqual({ code: 'AMOUNT_LIMIT' });
    expect(await available('A')).toBe(1);
    const limit = await post(app1, 'at-limit', cart('A'));
    expect(limit.statusCode).toBe(201);
    expect(limit.json()).toMatchObject({ amount: 2_147_483_647, currency: 'INR' });
  });

  it('reports stock summed across nodes above the PostgreSQL integer limit', async () => {
    await first.query(`
      INSERT INTO fulfilment_nodes VALUES ('LARGE-1', 0, 0), ('LARGE-2', 0, 0);
      INSERT INTO stock (sku_id, node_id, initial, safety_stock, available) VALUES
        ('A', 'LARGE-1', 2147483647, 0, 2147483647), ('A', 'LARGE-2', 2147483647, 1, 2147483647);
    `);
    expect((await readCatalog(first)).items).toContainEqual({ skuId: 'A', unitPrice: 10, sellable: 4_294_967_294 });
  });

  it('rejects online sales below the configured safety target', async () => {
    const result = await post(app1, 'below-floor', cart('LOW'));
    expect(result.statusCode).toBe(409);
    expect(result.json()).toEqual({ code: 'OUT_OF_STOCK' });
    expect(await available('LOW')).toBe(2);
  });

  it('uses another node when the nearer store has only one sellable unit', async () => {
    await first.query(`
      UPDATE stock SET safety_stock = 2 WHERE sku_id = 'B' AND node_id = 'N';
      INSERT INTO fulfilment_nodes VALUES ('FAR', 1, 1);
      INSERT INTO stock (sku_id, node_id, initial, safety_stock, available) VALUES ('B', 'FAR', 2, 0, 2);
    `);
    const result = await post(app1, 'safety-floor', cart('B', 2));
    expect(result.statusCode).toBe(201);
    const { rows } = await first.query('SELECT node_id, available, reserved FROM stock WHERE sku_id = $1 ORDER BY node_id', ['B']);
    expect(rows).toEqual([
      { node_id: 'FAR', available: 0, reserved: 2 },
      { node_id: 'N', available: 3, reserved: 0 },
    ]);
    expect(await inventoryViolations(first)).toEqual([]);
  });

  it('rolls back a first stock mutation when a later slice cannot be held', async () => {
    await expect(transaction(first, (client) => changeStock(client, [
      { skuId: 'A', nodeId: 'N', qty: 1 }, { skuId: 'B', nodeId: 'N', qty: 4 },
    ], 'hold'))).rejects.toBeInstanceOf(StockChanged);
    expect(await available('A')).toBe(1);
    expect(await available('B')).toBe(3);
  });

  it('releases expired stock in background reapers without another HTTP call', async () => {
    await first.query("UPDATE stock SET initial = 10, available = 10 WHERE sku_id = 'B'");
    const expired = await post(app1, 'expiry', cart('B', 3));
    expect(expired.statusCode).toBe(201);
    const counters = async () => (await first.query("SELECT available, reserved FROM stock WHERE sku_id = 'B'")).rows[0];
    expect(await counters()).toEqual({ available: 7, reserved: 3 });
    await first.query("UPDATE reservations SET expires_at = clock_timestamp() - interval '1 second'");
    const stop1 = startReaper(app1, first, 25);
    const stop2 = startReaper(app2, second, 25);
    try {
      await expect.poll(counters).toEqual({ available: 10, reserved: 0 });
      expect(await inventoryViolations(first)).toEqual([]);
    } finally {
      await Promise.all([stop1(), stop2()]);
    }
  });

  it('checks expiry after the claim lock and preserves stock already owned by checkout', async () => {
    const pending = (await post(app1, 'claim-after-expiry')).json<{ reservationId: string }>();
    const owner = await first.connect();
    try {
      await owner.query('BEGIN');
      await owner.query('SELECT id FROM reservations WHERE id = $1 FOR UPDATE', [pending.reservationId]);
      const claim = transaction(second, (client) => claimReservation(client, pending.reservationId));
      await owner.query("UPDATE reservations SET expires_at = clock_timestamp() - interval '1 second'");
      expect(await reapExpired(first)).toBe(0);
      await owner.query('COMMIT');
      expect(await claim).toEqual({ result: { statusCode: 409, body: '{"code":"RESERVATION_EXPIRED"}' } });
    } finally {
      await owner.query('ROLLBACK').finally(() => owner.release());
    }
    expect(await reapExpired(first)).toBe(1);
    const live = (await post(app1, 'live')).json<{ reservationId: string }>();
    expect(await transaction(second, (client) => claimReservation(client, live.reservationId)))
      .toHaveProperty('hold.id', live.reservationId);
    await first.query("UPDATE reservations SET expires_at = clock_timestamp() - interval '1 second'");
    expect(await reapExpired(first)).toBe(0);
    expect(await available('A')).toBe(0);
  });

  it('admits unrelated work during a duplicate storm and recovers a rolled-back key', async () => {
    const owner = await first.connect();
    try {
      await owner.query('BEGIN');
      expect(await admitKey(owner, 'reserve', 'storm', fingerprint(cart('A')))).toBe(true);
      const duplicates = Array.from({ length: 32 }, (_, index) =>
        post(index % 2 ? app1 : app2, 'storm'),
      );
      await setTimeout(120);
      expect((await post(app2, 'unrelated', cart('B'))).statusCode).toBe(201);
      await owner.query('ROLLBACK');
      const results = await Promise.all(duplicates);
      expect(new Set(results.map((result) => result.statusCode))).toEqual(new Set([201]));
      expect(new Set(results.map((result) => result.body)).size).toBe(1);
      expect((await post(app1, 'storm', cart('B'))).statusCode).toBe(422);
      expect(await inventoryViolations(first)).toEqual([]);
    } finally {
      await owner.query('ROLLBACK').finally(() => owner.release());
    }
  });

  it('detects a missing stock hold even when the stock row satisfies its checks', async () => {
    expect((await post(app1, 'broken')).statusCode).toBe(201);
    await first.query("UPDATE stock SET available = initial, reserved = 0 WHERE sku_id = 'A'");
    expect(await inventoryViolations(first)).toEqual([
      { sku_id: 'A', node_id: 'N', reserved: 0, held: '1', sold: 0, shipped: null },
    ]);
  });

  it('serves a new reservation after PostgreSQL drops an idle connection', async () => {
    const client = await first.connect();
    let pid: number;
    try {
      const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      pid = rows[0].pid;
    } finally {
      client.release();
    }
    const disconnected = once(first, 'error', { signal: AbortSignal.timeout(3_000) });
    const { rows } = await admin.query<{ terminated: boolean }>('SELECT pg_terminate_backend($1) AS terminated', [pid]);
    expect(rows[0].terminated).toBe(true);
    await disconnected;
    expect((await post(app1, 'after-disconnect')).statusCode).toBe(201);
  });
});
