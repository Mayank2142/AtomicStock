import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { parseCart } from '../backend/src/cart.js';
import { service } from '../backend/src/http.js';
import { paymentClient } from '../backend/src/payment.js';

describe('cart limits', () => {
  const destination = { lat: -90, lon: 180 };
  const line = { skuId: 'A', qty: 1 };

  it('rejects invalid quantities and accepts the coordinate and total quantity boundaries', () => {
    for (const qty of [0, -1, 1.5, '1', Number.NaN, 501]) {
      expect(parseCart({ lines: [{ ...line, qty }], destination })).toBeUndefined();
    }
    const lines = ['A', 'B', 'C', 'D'].map((skuId) => ({ skuId, qty: 500 }));
    expect(parseCart({ lines, destination })).toEqual({ lines, destination });
    expect(parseCart({ lines: [...lines, { skuId: 'E', qty: 1 }], destination })).toBeUndefined();
    expect(parseCart({ lines: [line], destination: { ...destination, lon: 180.01 } })).toBeUndefined();
    expect(parseCart({ lines: [line], destination: { ...destination, lat: Infinity } })).toBeUndefined();
    expect(parseCart({ lines: [{ ...line, qty: 500 }, line], destination })).toBeUndefined();
    expect(parseCart({ lines: Array.from({ length: 51 }, () => line), destination })).toBeUndefined();
  });
});

it('returns a retryable 503 for database outages and preserves malformed JSON errors', async () => {
  const app = service('test', async () => false);
  app.get('/unavailable', async () => {
    throw Object.assign(new Error('too many database connections'), { code: '53300' });
  });
  app.post('/example', async () => ({}));
  try {
    const unavailable = await app.inject('/unavailable');
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.json()).toEqual({ code: 'REQUEST_RETRY' });
    const invalid = await app.inject({
      method: 'POST', url: '/example', headers: { 'content-type': 'application/json' }, payload: '{',
    });
    expect(invalid.statusCode).toBe(400);
  } finally {
    await app.close();
  }
});

it('rejects payment redirects and observations with invalid money or missing-payment markers', async () => {
  const id = randomUUID();
  const money = { amount: 375, currency: 'INR' };
  const app = service('test-payment', async () => true);
  let observation: object = { paymentId: id, status: 'NOT_FOUND', ...money };
  let redirected = false;
  app.get(`/payments/${id}`, async () => observation);
  app.post(`/payments/${id}/charge`, async (_request, reply) => reply.redirect('/other', 307));
  app.post('/other', async () => {
    redirected = true;
    return { paymentId: id, status: 'CHARGED', ...money };
  });
  try {
    const client = paymentClient(await app.listen({ host: '127.0.0.1', port: 0 }));
    expect(await client.charge(id, money)).toBeUndefined();
    expect(redirected).toBe(false);
    expect(await client.lookup(id)).toBeUndefined();
    observation = { paymentId: id, status: 'CHARGED', ...money, amount: 0.5 };
    expect(await client.lookup(id)).toBeUndefined();
    observation = { paymentId: randomUUID(), status: 'CHARGED', ...money };
    expect(await client.lookup(id)).toBeUndefined();
    observation = { paymentId: id, status: 'NOT_FOUND', amount: 0, currency: '' };
    expect(await client.lookup(id)).toEqual(observation);
  } finally {
    await app.close();
  }
});
