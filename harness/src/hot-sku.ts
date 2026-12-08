/**
 * Hot-SKU contention benchmark: most shoppers want the same SKU.
 *
 *   tsx src/hot-sku.ts [--mode hold|checkout] [--n 4000] [--c 64] [--hot 0.9] [--hot-nodes 1] [--label x]
 *
 * Run it after `seed.ts --force` (it adds its own SKUs). It adds:
 *  - HOT-1: stocked at --hot-nodes node(s) with enough units that it never runs
 *    out, so every slowdown or failure measured is contention, not scarcity;
 *  - COLD-00..09 and ICE-10..19: plentiful, spread over many nodes, for the
 *    other cart lines. Rows are locked in SKU order, so half of them sort
 *    before HOT-1 and half after: the hot row is not always locked last.
 * Then --c closed-loop shoppers send --n requests, alternating replicas; --hot
 * of the carts contain HOT-1. Meanwhile Postgres is sampled every 20 ms for
 * sessions waiting on a lock. Same seed => same carts, so runs compare.
 *
 * Reports throughput, p50/p95/p99, statuses, lock waiters (mean and peak),
 * transactions rolled back, deadlocks and re-plans, and appends a JSON line to
 * out/hot-sku.jsonl.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { rng, arg, percentile, c } from './util.js';

const MODE = arg('mode', 'hold');
const N = Number(arg('n', '4000'));
const C = Number(arg('c', '64'));
const HOT = Number(arg('hot', '0.9'));
const HOT_NODES = Number(arg('hot-nodes', '1'));
/** total HOT-1 units; default: more than every cart could want, so it never runs out */
const HOT_UNITS = Number(arg('hot-units', '0')) || N * 2 + 10 * HOT_NODES;
const LABEL = arg('label', '');
const TARGETS = arg('targets', 'http://localhost:3001,http://localhost:3002').split(',');
const DB = arg('database-url', process.env.DATABASE_URL ?? 'postgres://app:app@localhost:55432/inventory');
const r = rng(Number(arg('seed', '11')));

const db = new pg.Client({ connectionString: DB });
await db.connect();

// ---- data: one hot SKU (at HOT_NODES warehouses), twenty plentiful ones
const { rows: nodes } = await db.query(`SELECT id FROM nodes ORDER BY (kind = 'warehouse') DESC, id`);
await db.query(`DELETE FROM stock WHERE sku = 'HOT-1' OR sku LIKE 'COLD-%' OR sku LIKE 'ICE-%'`);
const cold = (i: number) => `${i < 10 ? 'COLD' : 'ICE'}-${String(i).padStart(2, '0')}`;
await db.query(`INSERT INTO skus VALUES ('HOT-1', 'Hot item', 2500) ON CONFLICT DO NOTHING`);
for (const n of nodes.slice(0, HOT_NODES)) {
  await db.query(`INSERT INTO stock (sku, node_id, initial, safety) VALUES ('HOT-1', $1, $2, 2)`, [n.id, Math.ceil(HOT_UNITS / HOT_NODES) + 2]);
}
for (let i = 0; i < 20; i++) {
  const sku = cold(i);
  await db.query(`INSERT INTO skus VALUES ($1, $1, 900) ON CONFLICT DO NOTHING`, [sku]);
  for (const n of nodes) if (r() < 0.3) await db.query(`INSERT INTO stock (sku, node_id, initial, safety) VALUES ($1, $2, 1000, 1)`, [sku, n.id]);
}

// ---- the carts (deterministic)
const carts = Array.from({ length: N }, () => {
  const lines: { sku: string; qty: number }[] = [];
  if (r() < HOT) lines.push({ sku: 'HOT-1', qty: 1 });
  const extra = lines.length ? Math.floor(r() * 3) : 1 + Math.floor(r() * 2);
  for (let k = 0; k < extra; k++) lines.push({ sku: cold(Math.floor(r() * 20)), qty: 1 });
  return { lines: [...new Map(lines.map((l) => [l.sku, l])).values()], destination: { x: Math.round(r() * 1000), y: Math.round(r() * 1000) } };
});

// ---- Postgres counters before, and a lock-wait sampler
const counters = async () => (await db.query(
  `SELECT xact_commit::bigint c, xact_rollback::bigint rb, deadlocks::bigint dl FROM pg_stat_database WHERE datname = current_database()`)).rows[0];
const before = await counters();
const sampler = new pg.Client({ connectionString: DB });
await sampler.connect();
const waiters: number[] = [];
let sampling = true;
const sampling$ = (async () => {
  while (sampling) {
    const { rows } = await sampler.query(
      `SELECT count(*)::int n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
    waiters.push(rows[0].n);
    await new Promise((res) => setTimeout(res, 20));
  }
})();

// ---- the load
const lat: number[] = [];
const status = new Map<number, number>();
let next = 0, contention409 = 0;
const route = MODE === 'checkout' ? '/checkout' : '/reservations';
const t0 = performance.now();
await Promise.all(Array.from({ length: C }, async (_, w) => {
  for (let i = next++; i < N; i = next++) {
    const s = performance.now();
    let code = 0;
    try {
      const res = await fetch(`${TARGETS[(i + w) % TARGETS.length]}${route}`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': `hot-${randomUUID()}` },
        body: JSON.stringify(carts[i]),
      });
      code = res.status;
      const body = await res.text();
      if (code === 409 && body.includes('"contention"')) contention409++;   // refused although stock may remain
    } catch { code = 0; }
    lat.push(performance.now() - s);
    status.set(code, (status.get(code) ?? 0) + 1);
  }
}));
const wall = (performance.now() - t0) / 1000;
sampling = false; await sampling$; await sampler.end();
const after = await counters();
const { rows: [left] } = await db.query(`SELECT coalesce(sum(initial - reserved - sold - safety), 0)::int n FROM stock WHERE sku = 'HOT-1'`);
const { rows: [rp] } = await db.query(
  `SELECT count(*) FILTER (WHERE (plan->>'replans')::int > 0)::int replanned, count(*)::int holds FROM reservations`);
await db.end();

const ok = (status.get(201) ?? 0);
const res = {
  label: LABEL, mode: MODE, n: N, c: C, hot: HOT, hot_nodes: HOT_NODES,
  throughput: N / wall, ok_per_s: ok / wall, wall_s: wall,
  p50: percentile(lat, 50), p95: percentile(lat, 95), p99: percentile(lat, 99), max: Math.max(...lat),
  status: Object.fromEntries(status),
  lock_waiters_mean: waiters.reduce((s, x) => s + x, 0) / Math.max(1, waiters.length), lock_waiters_peak: Math.max(0, ...waiters),
  contention_409: contention409, hot_units_left: left.n,
  rolled_back: Number(after.rb) - Number(before.rb), deadlocks: Number(after.dl) - Number(before.dl), replanned_holds: rp.replanned,
};
console.log(`\n${c.bold(`hot SKU, ${MODE}`)}${LABEL ? ` [${LABEL}]` : ''}: ${N} requests, ${C} shoppers, ${(HOT * 100).toFixed(0)}% want HOT-1 (stocked at ${HOT_NODES} node${HOT_NODES > 1 ? 's' : ''})`);
console.log(`  throughput        ${res.throughput.toFixed(0)} req/s  (${res.ok_per_s.toFixed(0)} successful/s, ${wall.toFixed(1)} s)`);
console.log(`  latency ms        p50 ${res.p50.toFixed(0)}  p95 ${res.p95.toFixed(0)}  p99 ${res.p99.toFixed(0)}  max ${res.max.toFixed(0)}`);
console.log(`  statuses          ${[...status].map(([k, v]) => `${k}:${v}`).join('  ')}`);
console.log(`  lock waiters      mean ${res.lock_waiters_mean.toFixed(1)}  peak ${res.lock_waiters_peak}  (sessions blocked on a row lock, sampled every 20 ms)`);
console.log(`  rolled back ${res.rolled_back}  deadlocks ${res.deadlocks}  re-planned holds ${res.replanned_holds}  409 "contention" ${contention409} (HOT-1 units left ${left.n})`);
mkdirSync('out', { recursive: true });
appendFileSync('out/hot-sku.jsonl', JSON.stringify({ at: new Date().toISOString(), ...res }) + '\n');
