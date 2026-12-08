import { createHash } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import type { Pool, PoolClient } from 'pg';
import { object } from '../../src/cart.js';
import { transaction } from '../../src/db.js';
import { service } from '../../src/http.js';
import { uuid, type Money, type PaymentState } from '../../src/payment.js';

export type MockOutcome = 'charge' | 'decline' | 'timeout-debit' | 'timeout-empty' | 'delay-debit';
interface PaymentRow extends Money {
  state: PaymentState | 'EMPTY';
  charge_result: PaymentState | null;
}

function standardOutcome(id: string): MockOutcome {
  const digest = createHash('sha256').update(id).digest();
  const roll = digest.readUInt32BE(0) % 100;
  if (roll < 15) return 'decline';
  if (roll < 20) return digest[4] % 2 === 0 ? 'timeout-debit' : 'timeout-empty';
  return 'charge';
}

function bodyMoney(value: unknown): Money | undefined {
  const { amount, currency } = object(value) ?? {};
  if (typeof amount === 'number' && Number.isInteger(amount) && amount > 0 && amount <= 2_147_483_647
    && typeof currency === 'string' && /^[A-Z]{3}$/.test(currency)) return { amount, currency };
}

async function lockPayment(client: PoolClient, id: string, money: Money): Promise<PaymentRow> {
  await client.query(`
    INSERT INTO payments (id, amount, currency, state) VALUES ($1, $2, $3, 'EMPTY')
    ON CONFLICT DO NOTHING
  `, [id, money.amount, money.currency]);
  const { rows: [payment] } = await client.query<PaymentRow>(
    'SELECT amount, currency, state, charge_result FROM payments WHERE id = $1 FOR UPDATE', [id],
  );
  return payment;
}

function equalMoney(left: Money, right: Money): boolean {
  return left.amount === right.amount && left.currency === right.currency;
}

export function mockPayment(
  pool: Pool,
  replica = 'payment',
  outcome: (id: string) => MockOutcome = standardOutcome,
  delayMs = 2_500,
) {
  const app = service(replica, async () => {
    await pool.query('SELECT 1 FROM payments LIMIT 1');
    return true;
  });

  app.get<{ Params: { id: string } }>('/payments/:id', async (request, reply) => {
    const id = uuid(request.params.id);
    if (!id) return reply.code(400).send({ code: 'INVALID_PAYMENT_ID' });
    const { rows: [payment] } = await pool.query<PaymentRow>(
      'SELECT amount, currency, state FROM payments WHERE id = $1', [id],
    );
    return payment && payment.state !== 'EMPTY'
      ? { paymentId: id, status: payment.state, amount: payment.amount, currency: payment.currency }
      : { paymentId: id, status: 'NOT_FOUND', amount: 0, currency: '' };
  });

  app.post<{ Params: { id: string } }>('/payments/:id/charge', async (request, reply) => {
    const id = uuid(request.params.id);
    const money = bodyMoney(request.body);
    if (!id || !money) return reply.code(400).send({ code: 'INVALID_CHARGE' });
    const selected = outcome(id);
    if (selected === 'delay-debit') await setTimeout(delayMs);
    const result = await transaction(pool, async (client) => {
      const locked = await lockPayment(client, id, money);
      if (!equalMoney(locked, money)) return;
      if (locked.charge_result) return { status: locked.charge_result, pause: false };
      const status = locked.state === 'VOIDED' ? 'VOIDED'
        : selected === 'decline' ? 'DECLINED'
        : selected === 'timeout-empty' ? 'NOT_CHARGED' : 'CHARGED';
      await client.query('UPDATE payments SET state = $2, charge_result = $2 WHERE id = $1', [id, status]);
      if (status === 'CHARGED') {
        await client.query("INSERT INTO ledger VALUES ($1, 'DEBIT', $2, $3)", [id, money.amount, money.currency]);
      }
      return { status, pause: locked.state !== 'VOIDED' && selected.startsWith('timeout-') };
    });
    if (!result) return reply.code(409).send({ code: 'PAYMENT_MISMATCH' });
    if (result.pause) await setTimeout(delayMs);
    return { paymentId: id, status: result.status, ...money };
  });

  app.post<{ Params: { id: string } }>('/payments/:id/void', async (request, reply) => {
    const id = uuid(request.params.id);
    const money = bodyMoney(request.body);
    if (!id || !money) return reply.code(400).send({ code: 'INVALID_VOID' });
    const matched = await transaction(pool, async (client) => {
      const locked = await lockPayment(client, id, money);
      if (!equalMoney(locked, money)) return false;
      if (locked.state === 'CHARGED') {
        await client.query("INSERT INTO ledger VALUES ($1, 'REFUND', $2, $3)", [id, money.amount, money.currency]);
      }
      await client.query("UPDATE payments SET state = 'VOIDED' WHERE id = $1", [id]);
      return true;
    });
    if (!matched) return reply.code(409).send({ code: 'PAYMENT_MISMATCH' });
    return { paymentId: id, status: 'VOIDED', ...money };
  });

  return app;
}
