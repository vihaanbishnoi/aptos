/**
 * Fault injection for the harness (off unless CRASH_POINTS is set).
 * At a named point the process dies on the spot, like kill -9: no cleanup, no
 * finally blocks, no exit handlers; Postgres rolls back its open transactions.
 * Not process.kill(pid, 'SIGKILL'): in the container node is PID 1, and the
 * kernel drops any signal init sends itself, so that call silently did nothing.
 *
 *   CRASH_POINTS=before_charge,after_paid CRASH_RATE=0.02
 */
const points = new Set((process.env.CRASH_POINTS ?? '').split(',').map((s) => s.trim()).filter(Boolean));
const rate = Number(process.env.CRASH_RATE ?? 0);

export const CRASH_POINT_NAMES = [
  'hold_uncommitted',   // inside the reservation transaction, before COMMIT
  'order_created',      // checkout step 1 committed, saga not started
  'before_charge',      // PAYMENT_PENDING persisted, charge not sent
  'after_charge',       // the provider answered, the answer not persisted
  'after_unknown',      // PAYMENT_UNKNOWN persisted, lease not yet dropped
  'after_paid',         // PAID persisted, not yet allocated
  'release_uncommitted',// inside a release (decline / failed / expiry), before COMMIT
] as const;

export function crashPoint(name: (typeof CRASH_POINT_NAMES)[number]): void {
  if (rate > 0 && points.has(name) && Math.random() < rate) {
    process.stderr.write(`fault injection: dying at ${name}\n`);
    (process as any).reallyExit(137);   // exits now, skipping 'exit' handlers
  }
}
