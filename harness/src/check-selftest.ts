/**
 * Does the checker actually catch broken data? Each case corrupts one record
 * (committed, so the checker sees it), runs src/check.ts, requires it to FAIL
 * on the expected check, then undoes the corruption and requires a pass again.
 * Run it on a quiet stack after a load run:  tsx src/check-selftest.ts
 */
import pg from 'pg';
import { execFileSync } from 'node:child_process';
import { arg, c } from './util.js';

const DB = process.env.DATABASE_URL ?? 'postgres://app:app@localhost:55432/inventory';
const PAY = arg('payment', 'http://localhost:4000');

function runCheck(): { ok: boolean; out: string } {
  try { return { ok: true, out: execFileSync('npx', ['tsx', 'src/check.ts'], { encoding: 'utf8', env: process.env }) }; }
  catch (e: any) { return { ok: false, out: String(e.stdout ?? '') }; }
}
const failed = (out: string) => out.split('\n').filter((l) => l.includes('✗')).map((l) => l.replace(/\x1b\[[0-9;]*m/g, '').trim());

async function main() {
  const db = new pg.Client({ connectionString: DB }); await db.connect();
  const one = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows[0];
  const ledger = (body: object) => fetch(`${PAY}/debug/ledger`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  const base = runCheck();
  if (!base.ok) { console.log(c.red('the checker must pass before the self-test:'), failed(base.out)); process.exit(1); }

  const confirmed = await one(`SELECT o.id, o.amount_minor, o.idem_key, o.reservation_id FROM orders o WHERE state='CONFIRMED' LIMIT 1`);
  const alloc = await one(`SELECT * FROM allocations WHERE order_id=$1 LIMIT 1`, [confirmed.id]);
  const failedOrder = await one(`SELECT id FROM orders WHERE state IN ('PAYMENT_DECLINED','PAYMENT_FAILED') LIMIT 1`);
  const anyRow = await one(`SELECT sku, node_id FROM stock WHERE initial - safety - reserved - sold > 0 LIMIT 1`);
  if (!confirmed || !failedOrder || !anyRow) throw new Error('run a load first: need confirmed and failed orders');

  let lied: { id: string; plan: unknown } = { id: '', plan: null };
  const cases: { name: string; expect: string; apply: () => Promise<unknown>; undo: () => Promise<unknown> }[] = [
    { name: 'a reserved counter drifts by one unit', expect: 'counters match the ledgers',
      apply: () => db.query(`UPDATE stock SET reserved = reserved + 1 WHERE sku=$1 AND node_id=$2`, [anyRow.sku, anyRow.node_id]),
      undo: () => db.query(`UPDATE stock SET reserved = reserved - 1 WHERE sku=$1 AND node_id=$2`, [anyRow.sku, anyRow.node_id]) },
    { name: 'a confirmed order loses an allocation row', expect: 'allocated exactly its held units',
      apply: () => db.query(`DELETE FROM allocations WHERE order_id=$1 AND sku=$2 AND node_id=$3`, [alloc.order_id, alloc.sku, alloc.node_id]),
      undo: () => db.query(`INSERT INTO allocations VALUES ($1,$2,$3,$4)`, [alloc.order_id, alloc.sku, alloc.node_id, alloc.qty]) },
    { name: 'an order amount is off by one cent', expect: 'order amount = sum of qty x price',
      apply: () => db.query(`UPDATE orders SET amount_minor = amount_minor + 1 WHERE id=$1`, [confirmed.id]),
      undo: () => db.query(`UPDATE orders SET amount_minor = amount_minor - 1 WHERE id=$1`, [confirmed.id]) },
    { name: 'a failed order was in fact charged', expect: 'no charged order was failed',
      apply: () => ledger({ key: failedOrder.id, amount_minor: 100, status: 'charged' }),
      undo: () => ledger({ key: failedOrder.id, remove: true }) },
    { name: 'a charge with no order', expect: 'every charge belongs to an order',
      apply: () => ledger({ key: 'ghost-charge', amount_minor: 100, status: 'charged' }),
      undo: () => ledger({ key: 'ghost-charge', remove: true }) },
    { name: 'a consumed hold is marked expired (double use of stock)', expect: 'every hold is in the state its order says',
      apply: () => db.query(`UPDATE reservations SET status='EXPIRED' WHERE id=$1`, [confirmed.reservation_id]),
      undo: () => db.query(`UPDATE reservations SET status='CONSUMED' WHERE id=$1`, [confirmed.reservation_id]) },
    { name: 'a stored 201 response says 402', expect: 'stored checkout response matches its order',
      apply: () => db.query(`UPDATE idempotency SET status_code=402 WHERE route='checkout' AND key=$1`, [confirmed.idem_key]),
      undo: () => db.query(`UPDATE idempotency SET status_code=201 WHERE route='checkout' AND key=$1`, [confirmed.idem_key]) },
    { name: 'a finished order leaves its key in progress', expect: 'no finished order leaves its key IN_PROGRESS',
      apply: () => db.query(`UPDATE idempotency SET state='IN_PROGRESS' WHERE route='checkout' AND key=$1`, [confirmed.idem_key]),
      undo: () => db.query(`UPDATE idempotency SET state='DONE' WHERE route='checkout' AND key=$1`, [confirmed.idem_key]) },
    { name: 'an explanation claims a different distance', expect: '"why this node" explanation matches',
      apply: () => db.query(`UPDATE reservations SET plan = jsonb_set(plan, '{total_km}', to_jsonb((plan->>'total_km')::float + 5)) WHERE id=$1`, [confirmed.reservation_id]),
      undo: () => db.query(`UPDATE reservations SET plan = jsonb_set(plan, '{total_km}', to_jsonb((plan->>'total_km')::float - 5)) WHERE id=$1`, [confirmed.reservation_id]) },
    { name: 'an explanation gives a rejected node a reason that is not true', expect: '"why this node" explanation matches',
      // a proven-optimal plan cannot say "not in the best plan found (search cut short)"
      apply: async () => {
        lied = await one(`SELECT id, plan FROM reservations WHERE (plan->>'optimal')::bool AND jsonb_array_length(plan->'nearest_rejected') > 0 ORDER BY id LIMIT 1`);
        await db.query(`UPDATE reservations SET plan = jsonb_set(plan, '{nearest_rejected,0,reason}', '"not_used_by_best_plan_found"') WHERE id=$1`, [lied.id]);
      },
      undo: () => db.query(`UPDATE reservations SET plan = $2 WHERE id=$1`, [lied.id, lied.plan]) },
  ];

  let bad = 0;
  for (const k of cases) {
    await k.apply();
    const r = runCheck();
    const hit = !r.ok && failed(r.out).some((l) => l.includes(k.expect));
    await k.undo();
    console.log(`${hit ? c.green('✓ caught') : c.red('✗ MISSED')}  ${k.name}`);
    if (!hit) { bad++; console.log('   failed checks were:', failed(r.out)); }
  }
  // a direct oversell cannot even be written: the CHECK constraint refuses it
  let refused = false;
  try { await db.query(`UPDATE stock SET sold = initial - safety + 1 WHERE sku=$1 AND node_id=$2`, [anyRow.sku, anyRow.node_id]); }
  catch (e: any) { refused = e.code === '23514'; }
  console.log(`${refused ? c.green('✓ refused') : c.red('✗ ACCEPTED')}  writing an oversell directly (database CHECK constraint)`);
  const after = runCheck();
  console.log(after.ok ? c.green('✓ checker passes again after every corruption was undone') : c.red('✗ data not restored'));
  await db.end();
  process.exit(bad === 0 && refused && after.ok ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(2); });
