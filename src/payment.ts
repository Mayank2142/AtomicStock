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
        signal: AbortSignal.timeout(timeoutMs),
        headers: money ? { 'Content-Type': 'application/json', 'Idempotency-Key': `${action}:${id}` } : undefined,
        body: money ? JSON.stringify({ amount: money.amount, currency: money.currency }) : undefined,
      });
      if (!result.ok) return;
      const value = object(await result.json());
      if (value?.paymentId === id && typeof value.status === 'string' && states.has(value.status)
        && typeof value.amount === 'number' && typeof value.currency === 'string') {
        return {
          paymentId: id, status: value.status as PaymentState, amount: value.amount, currency: value.currency,
        };
      }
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
