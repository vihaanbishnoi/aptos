import { config } from '../config.js';

/**
 * Payment provider client. The order id is the provider-side idempotency key,
 * so re-sending a charge can never charge twice.
 *
 *  charge()    -> 'charged' | 'declined' | 'unknown' (timeout / network error / 5xx)
 *  reconcile() -> definite answer. It asks the provider to *cancel* the key:
 *                 if already charged the provider says 'charged'; otherwise the
 *                 key is tombstoned and can never be charged later. This fences
 *                 off a late-arriving timed-out request.
 */
export type ChargeResult = 'charged' | 'declined' | 'unknown';

export interface PaymentProvider {
  charge(orderId: string, amountMinor: number): Promise<ChargeResult>;
  reconcile(orderId: string): Promise<'charged' | 'not_charged' | 'unknown'>;
}

async function post(url: string, body: unknown, timeoutMs: number) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return { status: res.status, json: (await res.json().catch(() => ({}))) as any };
}

export const httpPayment: PaymentProvider = {
  async charge(orderId, amountMinor) {
    try {
      const { status, json } = await post(`${config.paymentUrl}/charges`, { key: orderId, amount_minor: amountMinor }, config.paymentTimeoutMs);
      if (status === 200 && json.status === 'charged') return 'charged';
      if (status === 402 || json.status === 'declined') return 'declined';
      return 'unknown';
    } catch {
      return 'unknown';
    }
  },
  async reconcile(orderId) {
    try {
      const { status, json } = await post(`${config.paymentUrl}/charges/${orderId}/cancel`, {}, config.paymentTimeoutMs);
      if (status !== 200) return 'unknown';
      if (json.status === 'charged') return 'charged';
      if (json.status === 'cancelled' || json.status === 'declined') return 'not_charged';
      return 'unknown';
    } catch {
      return 'unknown';
    }
  },
};
