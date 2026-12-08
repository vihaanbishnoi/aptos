/**
 * Invariant checker. Independent of the application code: it reads Postgres
 * and the payment provider's ledger directly and recomputes everything from
 * the ledgers (holds, allocations, charges) instead of trusting counters.
 *
 *   tsx src/check.ts            # invariants that must hold at ANY moment
 *   tsx src/check.ts --quiescent  # also: no stock left reserved, no open sagas
 *   tsx src/check.ts --wait 360   # poll until quiescent (max N seconds), then check
 */
import pg from 'pg';
import { arg, flag, c } from './util.js';

const DB = process.env.DATABASE_URL ?? 'postgres://app:app@localhost:55432/inventory';
const PAY = arg('payment', 'http://localhost:4000');
const OPEN = ['RESERVATION_CONFIRMED', 'PAYMENT_PENDING', 'PAYMENT_UNKNOWN', 'PAID'];

interface Check { name: string; ok: boolean; detail?: string }

async function run(quiescent: boolean): Promise<Check[]> {
  const db = new pg.Client({ connectionString: DB });
  await db.connect();
  const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail?: string) => checks.push({ name, ok, detail });

  try {
    // 1. stock equation per (sku,node), recomputed from the hold and allocation ledgers
    const rows = await q(`
      SELECT s.sku, s.node_id, s.initial, s.safety, s.reserved, s.sold,
             coalesce(h.q,0)::int AS held, coalesce(a.q,0)::int AS allocated
        FROM stock s
        LEFT JOIN (SELECT rl.sku, rl.node_id, sum(rl.qty) q FROM reservation_lines rl
                     JOIN reservations r ON r.id = rl.reservation_id
                    WHERE r.status IN ('HELD','CHECKOUT') GROUP BY 1,2) h USING (sku, node_id)
        LEFT JOIN (SELECT sku, node_id, sum(qty) q FROM allocations GROUP BY 1,2) a USING (sku, node_id)`);
    const bad = rows.filter((s) => {
      const available = s.initial - s.held - s.allocated;
      return s.reserved !== s.held || s.sold !== s.allocated || s.allocated + s.held + available !== s.initial || available < 0;
    });
    add(`sold + reserved + available = initial for all ${rows.length} (sku,node) rows`, bad.length === 0,
      bad.slice(0, 3).map((b) => JSON.stringify(b)).join(' '));
    const below = rows.filter((s) => s.initial - s.held - s.allocated < s.safety);
    add('no node below safety stock (no oversell)', below.length === 0, below.slice(0, 3).map((b) => `${b.sku}@${b.node_id}`).join(' '));

    // 2. allocations only for confirmed orders, and exactly their held lines
    const strayAlloc = await q(`SELECT DISTINCT a.order_id FROM allocations a JOIN orders o ON o.id=a.order_id WHERE o.state <> 'CONFIRMED'`);
    add('allocations exist only for CONFIRMED orders', strayAlloc.length === 0, strayAlloc.map((x) => x.order_id).join(' '));
    const mismatch = await q(`
      SELECT o.id FROM orders o WHERE o.state='CONFIRMED' AND EXISTS (
        (SELECT sku,node_id,qty FROM reservation_lines WHERE reservation_id=o.reservation_id
          EXCEPT SELECT sku,node_id,qty FROM allocations WHERE order_id=o.id)
        UNION ALL
        (SELECT sku,node_id,qty FROM allocations WHERE order_id=o.id
          EXCEPT SELECT sku,node_id,qty FROM reservation_lines WHERE reservation_id=o.reservation_id))`);
    add('every CONFIRMED order allocated exactly its held units', mismatch.length === 0, mismatch.slice(0, 3).map((x) => x.id).join(' '));

    // 3. money: provider ledger vs orders
    const ledger = await (await fetch(`${PAY}/ledger`)).json() as { entries: { key: string; amount_minor: number; status: string }[] };
    const charged = new Map(ledger.entries.filter((e) => e.status === 'charged').map((e) => [e.key, e.amount_minor]));
    const orders = await q(`SELECT id, state, amount_minor FROM orders`);
    const byId = new Map(orders.map((o) => [o.id, o]));
    const chargedNoOrder = [...charged.keys()].filter((k) => !byId.has(k));
    const chargedButFailed = orders.filter((o) => charged.has(o.id) && (o.state === 'PAYMENT_DECLINED' || o.state === 'PAYMENT_FAILED'));
    const confirmedNotCharged = orders.filter((o) => o.state === 'CONFIRMED' && !charged.has(o.id));
    const amountDiff = orders.filter((o) => charged.has(o.id) && charged.get(o.id) !== Number(o.amount_minor));
    add('every charge belongs to an order; no charged order was failed/released',
      chargedNoOrder.length + chargedButFailed.length === 0, `${chargedNoOrder.length} orphan charges, ${chargedButFailed.length} charged-but-failed`);
    add('every CONFIRMED order was charged exactly its amount', confirmedNotCharged.length + amountDiff.length === 0,
      `${confirmedNotCharged.length} not charged, ${amountDiff.length} wrong amount`);
    const sumConfirmed = orders.filter((o) => o.state === 'CONFIRMED').reduce((s, o) => s + Number(o.amount_minor), 0);
    const sumInFlight = orders.filter((o) => OPEN.includes(o.state) && charged.has(o.id)).reduce((s, o) => s + Number(o.amount_minor), 0);
    const sumCharged = [...charged.values()].reduce((s, v) => s + v, 0);
    add(`money adds up: charged ${sumCharged} = confirmed ${sumConfirmed} + in-flight ${sumInFlight}`, sumCharged === sumConfirmed + sumInFlight);

    // 4. one order per idempotency key (unique index) and per reservation
    const dupRes = await q(`SELECT reservation_id FROM orders GROUP BY 1 HAVING count(*) > 1`);
    add('at most one order per reservation', dupRes.length === 0);

    // 5. holds past expiry must be gone (10 s grace for the 1 s sweeper)
    const stale = await q(`SELECT count(*)::int n FROM reservations WHERE status='HELD' AND expires_at < now() - interval '10 seconds'`);
    add('no expired hold still holding stock', stale[0].n === 0, `${stale[0].n} stale`);

    if (quiescent) {
      const reserved = await q(`SELECT coalesce(sum(reserved),0)::int n FROM stock`);
      const open = await q(`SELECT state, count(*)::int n FROM orders WHERE state = ANY($1) GROUP BY 1`, [OPEN]);
      add('quiescent: reserved stock is 0', reserved[0].n === 0, `${reserved[0].n} units still reserved`);
      add('quiescent: no saga left open', open.length === 0, JSON.stringify(open));
    }

    const handed = await q(`SELECT count(*)::int n FROM orders
      WHERE jsonb_array_length(history) > 1 AND history->0->>'by' <> history->-1->>'by'`);
    console.log(c.dim(`sagas finished by a different replica than the one that started them: ${handed[0].n}`));

    const summary = await q(`SELECT state, count(*)::int n FROM orders GROUP BY 1 ORDER BY 1`);
    const units = await q(`SELECT sum(initial)::int initial, sum(reserved)::int reserved, sum(sold)::int sold, sum(safety)::int safety FROM stock`);
    console.log(c.dim(`orders: ${summary.map((s) => `${s.state}=${s.n}`).join(' ')}`));
    console.log(c.dim(`units:  initial=${units[0].initial} sold=${units[0].sold} reserved=${units[0].reserved} safety=${units[0].safety}`));
  } finally {
    await db.end();
  }
  return checks;
}

async function main() {
  const wait = Number(arg('wait', '0'));
  let quiescent = flag('quiescent') || wait > 0;
  if (wait > 0) {
    const db = new pg.Client({ connectionString: DB }); await db.connect();
    const t0 = Date.now();
    for (;;) {
      const r = (await db.query(`SELECT coalesce(sum(reserved),0)::int n, (SELECT count(*)::int FROM orders WHERE state = ANY($1)) o FROM stock`, [OPEN])).rows[0];
      process.stdout.write(`\r  waiting for quiescence: reserved=${r.n} open_sagas=${r.o}  (${Math.round((Date.now() - t0) / 1000)} s)   `);
      if ((r.n === 0 && r.o === 0) || Date.now() - t0 > wait * 1000) break;
      await new Promise((res) => setTimeout(res, 5000));
    }
    console.log(); await db.end();
  }
  const checks = await run(quiescent);
  for (const ch of checks) console.log(`${ch.ok ? c.green('✓') : c.red('✗')} ${ch.name}${!ch.ok && ch.detail ? c.dim(`  — ${ch.detail}`) : ''}`);
  const ok = checks.every((x) => x.ok);
  console.log(ok ? c.green(c.bold('ALL INVARIANTS HOLD')) : c.red(c.bold('INVARIANT VIOLATED')));
  process.exit(ok ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(2); });
