import type { Db } from './db.js';
import { withTx } from './db.js';
import { config } from './config.js';
import { releaseLines } from './inventory/reserve.js';
import { drive, OPEN_STATES } from './checkout/saga.js';
import type { PaymentProvider } from './payment/client.js';
import { crashPoint } from './faults.js';

/**
 * Expiry sweeper (runs on every replica). Releases HELD reservations past
 * expires_at, using the DATABASE clock so replica clock skew does not matter.
 * Each hold is released in its own transaction under FOR UPDATE SKIP LOCKED,
 * so two replicas never release the same hold twice.
 */
export async function sweepExpired(db: Db, batch = 200): Promise<number> {
  const { rows } = await db.query(
    `SELECT id FROM reservations WHERE status='HELD' AND expires_at <= now() ORDER BY expires_at LIMIT $1`, [batch]);
  let released = 0;
  for (const { id } of rows) {
    const ok = await withTx(db, async (tx) => {
      const locked = await tx.query(
        `SELECT id FROM reservations WHERE id=$1 AND status='HELD' AND expires_at <= now() FOR UPDATE SKIP LOCKED`, [id]);
      if (locked.rowCount !== 1) return false;
      await tx.query(`UPDATE reservations SET status='EXPIRED', closed_at=now() WHERE id=$1`, [id]);
      await releaseLines(tx, id);   // stock rows last: locked only until COMMIT
      crashPoint('release_uncommitted');
      return true;
    });
    if (ok) released++;
  }
  return released;
}

/**
 * Saga recovery + payment reconciler (runs on every replica).
 * Claims open orders whose lease has lapsed (owner crashed, or parked in
 * PAYMENT_UNKNOWN waiting for its next reconcile attempt) and resumes them.
 */
export async function recoverSagas(db: Db, pay: PaymentProvider, owner = config.replicaId, batch = 20): Promise<number> {
  // every claim gets a fresh token, so a driver from an earlier claim is fenced out
  const { rows } = await db.query(
    `UPDATE orders SET lease_owner=$1, lease_token=gen_random_uuid(), lease_until = now() + make_interval(secs => $2)
      WHERE id IN (SELECT id FROM orders WHERE state = ANY($3) AND lease_until < now()
                    ORDER BY lease_until LIMIT $4 FOR UPDATE SKIP LOCKED)
      RETURNING id, lease_token`, [owner, config.leaseSeconds, OPEN_STATES, batch]);
  await Promise.all(rows.map((r) => drive(db, pay, r.id, { owner, token: r.lease_token }).catch(() => {})));
  return rows.length;
}

/**
 * PAYMENT_UNKNOWN has no automatic deadline on purpose: releasing the stock
 * without a definite answer could sell units that were paid for. Instead the
 * backlog is measured, and a replica logs a warning (an alert, in production)
 * when the oldest one passes UNKNOWN_ALERT_SECONDS.
 */
export async function unknownBacklog(db: Db): Promise<{ n: number; oldest_s: number }> {
  const { rows } = await db.query(
    `SELECT count(*)::int AS n, coalesce(extract(epoch FROM now() - min(updated_at)), 0)::int AS oldest_s
       FROM orders WHERE state = 'PAYMENT_UNKNOWN'`);
  return rows[0];
}

export function startWorkers(db: Db, pay: PaymentProvider, log: (msg: string, extra?: object) => void) {
  let stopped = false;
  const loop = (name: string, everyMs: number, fn: () => Promise<number>) => {
    const tick = async () => {
      if (stopped) return;
      try {
        const n = await fn();
        if (n > 0) log(`${name}`, { count: n });
      } catch (e: any) {
        log(`${name} failed`, { error: e?.message });
      }
      setTimeout(tick, everyMs);
    };
    setTimeout(tick, everyMs);
  };
  loop('expired holds released', config.sweepIntervalMs, () => sweepExpired(db));
  loop('sagas resumed', config.recoveryIntervalMs, () => recoverSagas(db, pay));
  loop('payment unknown past alert age', 10_000, async () => {
    const b = await unknownBacklog(db);
    return b.oldest_s > config.unknownAlertSeconds ? b.n : 0;
  });
  return () => { stopped = true; };
}
