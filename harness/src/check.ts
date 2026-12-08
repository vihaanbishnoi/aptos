/**
 * Invariant checker. Independent of the application code: it reads Postgres
 * and the payment provider's ledger directly and recomputes everything from
 * the ledgers (holds, allocations, charges, stored responses, prices) instead
 * of trusting counters or the app's own summaries.
 *
 *   tsx src/check.ts              # invariants that must hold at ANY moment
 *   tsx src/check.ts --quiescent  # also: no stock reserved, no open sagas, no charge in flight
 *   tsx src/check.ts --wait 360   # poll until quiescent (max N seconds), then check
 */
import pg from 'pg';
import { arg, flag, c } from './util.js';

const DB = process.env.DATABASE_URL ?? 'postgres://app:app@localhost:55432/inventory';
const PAY = arg('payment', 'http://localhost:4000');
const OPEN = ['RESERVATION_CONFIRMED', 'PAYMENT_PENDING', 'PAYMENT_UNKNOWN', 'PAID'];
const FAILED = ['PAYMENT_DECLINED', 'PAYMENT_FAILED'];

interface Check { name: string; ok: boolean; detail?: string }
const ids = (xs: unknown[]) => xs.slice(0, 3).map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
const dist = (ax: number, ay: number, bx: number, by: number) => Math.round(Math.hypot(ax - bx, ay - by) * 1000) / 1000;

async function run(quiescent: boolean): Promise<Check[]> {
  const db = new pg.Client({ connectionString: DB });
  await db.connect();
  const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail?: string) => checks.push({ name, ok, detail });

  try {
    // One snapshot for every DB read, so checks cannot disagree with each other mid-run.
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');

    // 1. stock: the counters must equal what the hold and allocation ledgers say
    const rows = await q(`
      SELECT s.sku, s.node_id, s.initial, s.safety, s.reserved, s.sold,
             coalesce(h.q,0)::int AS held, coalesce(a.q,0)::int AS allocated
        FROM stock s
        LEFT JOIN (SELECT rl.sku, rl.node_id, sum(rl.qty) q FROM reservation_lines rl
                     JOIN reservations r ON r.id = rl.reservation_id
                    WHERE r.status IN ('HELD','CHECKOUT') GROUP BY 1,2) h USING (sku, node_id)
        LEFT JOIN (SELECT sku, node_id, sum(qty) q FROM allocations GROUP BY 1,2) a USING (sku, node_id)`);
    const counterDrift = rows.filter((s) => s.reserved !== s.held || s.sold !== s.allocated);
    add(`counters match the ledgers: reserved = live holds, sold = allocations (${rows.length} rows)`, counterDrift.length === 0, ids(counterDrift));
    const negative = rows.filter((s) => s.initial - s.held - s.allocated < 0);
    add('sold + reserved + available = initial with available >= 0 (no oversell)', negative.length === 0, ids(negative));
    const below = rows.filter((s) => s.initial - s.held - s.allocated < s.safety);
    add('no node below safety stock', below.length === 0, below.slice(0, 3).map((b) => `${b.sku}@${b.node_id}`).join(' '));
    const ghost = await q(`SELECT rl.reservation_id, rl.sku, rl.node_id FROM reservation_lines rl
      LEFT JOIN stock s USING (sku, node_id) WHERE s.sku IS NULL OR s.initial = 0 LIMIT 3`);
    add('every hold line is on a node that stocks the SKU', ghost.length === 0, ids(ghost));

    // 2. reservation lifecycle <-> order state
    const life = await q(`
      SELECT r.id, r.status, o.state FROM reservations r LEFT JOIN orders o ON o.reservation_id = r.id
       WHERE NOT (
         (r.status IN ('HELD','EXPIRED') AND o.id IS NULL)
      OR (r.status = 'CHECKOUT' AND o.state = ANY($1))
      OR (r.status = 'CONSUMED' AND o.state = 'CONFIRMED')
      OR (r.status = 'RELEASED' AND o.state = ANY($2)))`, [OPEN, FAILED]);
    add('every hold is in the state its order says (no leaked CHECKOUT hold, no double use)', life.length === 0, ids(life));

    // 3. allocations
    const strayAlloc = await q(`SELECT DISTINCT a.order_id FROM allocations a JOIN orders o ON o.id=a.order_id WHERE o.state <> 'CONFIRMED'`);
    add('allocations exist only for CONFIRMED orders', strayAlloc.length === 0, ids(strayAlloc.map((x) => x.order_id)));
    const mismatch = await q(`
      SELECT o.id FROM orders o WHERE o.state='CONFIRMED' AND EXISTS (
        (SELECT sku,node_id,qty FROM reservation_lines WHERE reservation_id=o.reservation_id
          EXCEPT SELECT sku,node_id,qty FROM allocations WHERE order_id=o.id)
        UNION ALL
        (SELECT sku,node_id,qty FROM allocations WHERE order_id=o.id
          EXCEPT SELECT sku,node_id,qty FROM reservation_lines WHERE reservation_id=o.reservation_id))`);
    add('every CONFIRMED order allocated exactly its held units', mismatch.length === 0, ids(mismatch.map((x) => x.id)));

    // 4. money: amounts recomputed from prices, then the provider's ledger against the orders
    const wrongAmount = await q(`
      SELECT o.id, o.amount_minor, sum(rl.qty * k.price_minor)::bigint AS from_prices
        FROM orders o JOIN reservation_lines rl ON rl.reservation_id = o.reservation_id JOIN skus k ON k.sku = rl.sku
       GROUP BY o.id, o.amount_minor HAVING o.amount_minor <> sum(rl.qty * k.price_minor) LIMIT 3`);
    add('every order amount = sum of qty x price of its lines', wrongAmount.length === 0, ids(wrongAmount));
    const ledger = await (await fetch(`${PAY}/ledger`)).json() as { entries: { key: string; amount_minor: number; status: string }[] };
    const charged = new Map(ledger.entries.filter((e) => e.status === 'charged').map((e) => [e.key, e.amount_minor]));
    const orders = await q(`SELECT id, state, amount_minor, idem_key, history FROM orders`);
    const byId = new Map(orders.map((o) => [o.id, o]));
    // the ledger is read after the DB snapshot, so an order created in between is not an orphan: look again outside it
    const maybeOrphan = [...charged.keys()].filter((k) => !byId.has(k));
    const fresh = new pg.Client({ connectionString: DB }); await fresh.connect();
    const exists = new Set((await fresh.query('SELECT id::text FROM orders WHERE id::text = ANY($1)', [maybeOrphan])).rows.map((r) => r.id));
    await fresh.end();
    const chargedNoOrder = maybeOrphan.filter((k) => !exists.has(k));
    const chargedButFailed = orders.filter((o) => charged.has(o.id) && FAILED.includes(o.state));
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

    // 5. idempotency: every stored response agrees with the records it describes
    const keys = await q(`SELECT route, key, state, status_code, body FROM idempotency`);
    const ordersByKey = new Map(orders.map((o) => [o.idem_key, o]));
    const badCheckout: unknown[] = [];
    const badReservation: unknown[] = [];
    const resLines = new Map<string, string>();
    for (const r of await q(`SELECT reservation_id, string_agg(sku||'@'||node_id||'x'||qty, ',' ORDER BY sku, node_id) AS l
                               FROM reservation_lines GROUP BY 1`)) resLines.set(r.reservation_id, r.l);
    for (const k of keys) {
      if (k.state !== 'DONE') continue;
      const body = JSON.parse(k.body);
      if (k.route === 'checkout') {
        const o = ordersByKey.get(k.key);
        if (k.status_code === 201 || k.status_code === 402 || k.status_code === 202) {
          const want = k.status_code === 201 ? ['CONFIRMED'] : k.status_code === 402 ? FAILED : null;
          const okState = o && o.id === body.order_id && (want ? want.includes(o.state)
            : o.history.some((h: any) => h.state === 'PAYMENT_UNKNOWN'));
          if (!okState) badCheckout.push({ key: k.key, code: k.status_code, state: o?.state });
        } else if (o) badCheckout.push({ key: k.key, code: k.status_code, note: 'error response but an order exists' });
      } else if (k.route === 'reservations' && k.status_code === 201) {
        const want = [...body.lines].sort((a: any, b: any) => (a.sku + a.node_id < b.sku + b.node_id ? -1 : 1))
          .map((l: any) => `${l.sku}@${l.node_id}x${l.qty}`).join(',');
        if (resLines.get(body.reservation_id) !== want) badReservation.push(k.key);
      }
    }
    add('every stored checkout response matches its order (201 = CONFIRMED, 402 = failed, 202 = went through UNKNOWN)', badCheckout.length === 0, ids(badCheckout));
    add('every stored 201 reservation response matches the hold actually placed', badReservation.length === 0, ids(badReservation));
    const checkoutKeys = new Map(keys.filter((k) => k.route === 'checkout').map((k) => [k.key, k]));
    const orphanOrders = orders.filter((o) => !checkoutKeys.has(o.idem_key));
    add('every order has its idempotency key', orphanOrders.length === 0, ids(orphanOrders.map((o) => o.id)));
    const stuckKeys = orders.filter((o) => !OPEN.includes(o.state) && checkoutKeys.get(o.idem_key)?.state !== 'DONE');
    add('no finished order leaves its key IN_PROGRESS (a retry would wait forever)', stuckKeys.length === 0, ids(stuckKeys.map((o) => o.id)));

    // 6. the stored "why this node" explanation agrees with the hold
    const explained = await q(`
      SELECT r.id, r.plan, r.dest_x, r.dest_y,
             json_agg(json_build_object('sku', rl.sku, 'node', rl.node_id, 'qty', rl.qty, 'x', n.x_km, 'y', n.y_km)) AS lines
        FROM reservations r JOIN reservation_lines rl ON rl.reservation_id = r.id JOIN nodes n ON n.id = rl.node_id
       GROUP BY r.id`);
    const badExplain: unknown[] = [];
    // each rejected node's reason must be a fact about the stored plan (see explainDoc in reserve.ts)
    const reasonTrue = (n: any, p: any) => {
      const g = p.greedy, inG = g?.nodes.includes(n.node);
      switch (n.reason) {
        case 'greedy_pick_would_split_shipment': return inG && g.shipments > p.shipments;
        case 'greedy_pick_costs_more_km': return inG && g.shipments === p.shipments && g.total_km > p.total_km;
        case 'safety_stock_reserved_for_stores': return (n.safety_blocked_skus ?? []).length > 0;
        case 'no_sellable_stock_for_cart': return Object.keys(n.sellable).length === 0
          || p.chosen.flatMap((c: any) => c.lines).every((l: any) => !(n.sellable[l.sku] > 0));
        case 'not_needed_for_min_shipments': return p.optimal === true;
        case 'not_used_by_best_plan_found': return p.optimal === false;
        default: return false;
      }
    };
    for (const r of explained) {
      const p = r.plan, nodes = new Map<string, number>();
      for (const l of r.lines) nodes.set(l.node, dist(l.x, l.y, r.dest_x, r.dest_y));
      const km = Math.round([...nodes.values()].reduce((s, v) => s + v, 0) * 1000) / 1000;
      const chosen = p.chosen.map((c: any) => c.node).sort();
      const chosenUnits = p.chosen.flatMap((c: any) => c.lines).reduce((s: number, l: any) => s + l.qty, 0);
      const heldUnits = r.lines.reduce((s: number, l: any) => s + l.qty, 0);
      const beat = p.greedy ? p.greedy.shipments > p.shipments || (p.greedy.shipments === p.shipments && p.greedy.total_km > p.total_km) : false;
      const ok = JSON.stringify(chosen) === JSON.stringify([...nodes.keys()].sort()) && p.shipments === nodes.size
        && Math.abs(p.total_km - km) < 0.01 && chosenUnits === heldUnits && p.beat_greedy === beat
        && (!p.greedy || p.greedy.shipments >= p.shipments)
        && p.nearest_rejected.every((n: any) => !chosen.includes(n.node) && reasonTrue(n, p));
      if (!ok) badExplain.push(r.id);
    }
    add(`every "why this node" explanation matches the hold placed (${explained.length} holds)`, badExplain.length === 0, ids(badExplain));

    // 7. holds past expiry must be gone (10 s grace for the 1 s sweeper)
    const stale = await q(`SELECT count(*)::int n FROM reservations WHERE status='HELD' AND expires_at < now() - interval '10 seconds'`);
    add('no expired hold still holding stock', stale[0].n === 0, `${stale[0].n} stale`);

    if (quiescent) {
      const reserved = await q(`SELECT coalesce(sum(reserved),0)::int n FROM stock`);
      const open = await q(`SELECT state, count(*)::int n FROM orders WHERE state = ANY($1) GROUP BY 1`, [OPEN]);
      const processing = ledger.entries.filter((e) => e.status === 'processing');
      add('quiescent: reserved stock is 0', reserved[0].n === 0, `${reserved[0].n} units still reserved`);
      add('quiescent: no saga left open', open.length === 0, JSON.stringify(open));
      add('quiescent: no charge still in flight at the provider (a late charge could land after this check)', processing.length === 0, `${processing.length} processing`);
    }

    const handed = await q(`SELECT count(*)::int n FROM orders
      WHERE jsonb_array_length(history) > 1 AND history->0->>'by' <> history->-1->>'by'`);
    // Two kinds of handoff. A replica that parked the order in PAYMENT_UNKNOWN let go of it on purpose,
    // and any replica's reconciler may pick it up. Any other handoff means the first replica stopped
    // mid-saga (killed) and recovery took over: time that from its last step to the next replica's first.
    const handoffs = await q(`
      WITH h AS (SELECT o.id, x.ord, (x.e->>'at')::timestamptz AS at, x.e->>'by' AS by, x.e->>'state' AS st,
                        o.history->0->>'by' AS first_by
                   FROM orders o, jsonb_array_elements(o.history) WITH ORDINALITY x(e, ord)
                  WHERE o.history->0->>'by' <> o.history->-1->>'by'),
           t AS (SELECT id, (array_agg(st ORDER BY ord DESC) FILTER (WHERE by = first_by))[1] = 'PAYMENT_UNKNOWN' AS parked,
                        extract(epoch FROM min(at) FILTER (WHERE by <> first_by) - max(at) FILTER (WHERE by = first_by)) AS s
                   FROM h GROUP BY id)
      SELECT parked, count(*)::int n, round(min(s)::numeric, 1) AS lo,
             round((percentile_cont(0.5) WITHIN GROUP (ORDER BY s))::numeric, 1) AS mid, round(max(s)::numeric, 1) AS hi
        FROM t GROUP BY parked ORDER BY parked`);
    const crash = handoffs.find((r) => !r.parked), parked = handoffs.find((r) => r.parked);
    console.log(c.dim(`sagas finished by a different replica than the one that started them: ${handed[0].n}`));
    if (crash) console.log(c.dim(`  ${crash.n} taken over after their replica stopped mid-saga, ${crash.lo}-${crash.hi} s after its last step (median ${crash.mid} s)`));
    if (parked) console.log(c.dim(`  ${parked.n} picked up from PAYMENT_UNKNOWN by another replica's reconciler`));
    const summary = await q(`SELECT state, count(*)::int n FROM orders GROUP BY 1 ORDER BY 1`);
    const units = await q(`SELECT sum(initial)::int initial, sum(reserved)::int reserved, sum(sold)::int sold, sum(safety)::int safety FROM stock`);
    console.log(c.dim(`orders: ${summary.map((s) => `${s.state}=${s.n}`).join(' ')}`));
    console.log(c.dim(`units:  initial=${units[0].initial} sold=${units[0].sold} reserved=${units[0].reserved} safety=${units[0].safety}`));
    await db.query('COMMIT');
  } finally {
    await db.end();
  }
  return checks;
}

async function main() {
  const wait = Number(arg('wait', '0'));
  const quiescent = flag('quiescent') || wait > 0;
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
