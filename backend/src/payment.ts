import { object } from './cart.js';

export type PaymentState = 'CHARGED' | 'DECLINED' | 'NOT_CHARGED' | 'VOIDED' | 'NOT_FOUND';
export interface Money {
  amount: number;
  currency: string;
}
export interface PaymentObservation extends Money {
  paymentId: string;
  status: PaymentState;
}

const states = new Set<string>(['CHARGED', 'DECLINED', 'NOT_CHARGED', 'VOIDED', 'NOT_FOUND']);
export const maxPaymentAmount = 2_147_483_647;

export function parseMoney(value: unknown): Money | undefined {
  const { amount, currency } = object(value) ?? {};
  if (typeof amount === 'number' && Number.isInteger(amount) && amount > 0 && amount <= maxPaymentAmount
    && typeof currency === 'string' && /^[A-Z]{3}$/.test(currency)) return { amount, currency };
}

export function paymentNotFound(id: string, value: PaymentObservation | undefined): boolean {
  return value?.paymentId === id && value.status === 'NOT_FOUND' && value.amount === 0 && value.currency === '';
}

export function uuid(value: unknown): string | undefined {
  return typeof value === 'string'
    && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value)
    ? value.toLowerCase() : undefined;
}

export function paymentClient(baseUrl: string, timeoutMs = 2_000) {
  async function call(
    verb: 'GET' | 'POST',
    id: string,
    action?: 'charge' | 'void',
    money?: Money,
  ): Promise<PaymentObservation | undefined> {
    try {
      const result = await fetch(new URL(`/payments/${id}${action ? `/${action}` : ''}`, baseUrl), {
        method: verb,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers: money ? { 'Content-Type': 'application/json', 'Idempotency-Key': `${action}:${id}` } : undefined,
        body: money ? JSON.stringify({ amount: money.amount, currency: money.currency }) : undefined,
      });
      if (!result.ok) {
        await result.body?.cancel();
        return;
      }
      const value = object(await result.json());
      if (value?.paymentId !== id || typeof value.status !== 'string' || !states.has(value.status)) return;
      if (value.status === 'NOT_FOUND') {
        if (verb === 'GET' && value.amount === 0 && value.currency === '') {
          return { paymentId: id, status: 'NOT_FOUND', amount: 0, currency: '' };
        }
        return;
      }
      const observedMoney = parseMoney(value);
      if (observedMoney) return { paymentId: id, status: value.status as PaymentState, ...observedMoney };
    } catch {
      // A lost provider response leaves the payment outcome unresolved.
    }
  }
  return {
    charge: (id: string, money: Money) => call('POST', id, 'charge', money),
    lookup: (id: string) => call('GET', id),
    void: (id: string, money: Money) => call('POST', id, 'void', money),
  };
}

export type PaymentClient = ReturnType<typeof paymentClient>;
