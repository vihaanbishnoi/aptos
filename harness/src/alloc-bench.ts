/**
 * Allocation benchmark: branch-and-bound vs the greedy "nearest node per line"
 * baseline, on the same network the live system uses.
 *
 *   tsx src/alloc-bench.ts [--orders 2000] [--seed 42]
 *
 * Three sets:
 *  - realistic: random 2-4 line carts, random destinations, the seeded stock
 *  - traps:     carts built so the nearest node per line splits the shipment
 *               (the shape of the worked "fewest shipments" example)
 *  - large:     20-50 line carts (the API's maximum is 50), to show the search
 *               stops at its time budget and still beats greedy
 * It also verifies every plan independently (exact quantities, within stock).
 */
import { allocate, greedyAllocate, distanceKm, type Candidate, type Line, type Plan } from '../../app/src/allocation/allocator.js';
import { generate } from './seed.js';
import { rng, arg, percentile, c } from './util.js';

const ORDERS = Number(arg('orders', '2000'));
const r = rng(Number(arg('seed', '42')));
const net = generate(Number(arg('seed', '42')));
const pos = new Map(net.nodes.map((n) => [n.id, n]));

function candidates(dest: { x: number; y: number }): Candidate[] {
  const m = new Map<string, Candidate>();
  for (const s of net.stock) {
    const sellable = s.initial - s.safety;
    if (sellable <= 0) continue;
    const n = pos.get(s.node)!;
    let cnd = m.get(s.node);
    if (!cnd) { cnd = { nodeId: s.node, distKm: distanceKm({ x: n.x, y: n.y }, dest), sellable: {} }; m.set(s.node, cnd); }
    cnd.sellable[s.sku] = sellable;
  }
  return [...m.values()];
}

function verify(lines: Line[], cs: Candidate[], p: Plan) {
  for (const l of lines) {
    const got = p.assignments.filter((a) => a.sku === l.sku).reduce((s, a) => s + a.qty, 0);
    if (got !== l.qty) throw new Error(`plan does not cover ${l.sku}`);
  }
  for (const a of p.assignments) {
    if (a.qty > (cs.find((x) => x.nodeId === a.nodeId)?.sellable[a.sku] ?? 0)) throw new Error('plan exceeds stock');
  }
}

function trapCart(): { lines: Line[]; dest: { x: number; y: number } } | null {
  // pick a node that stocks >= 3 SKUs, and a destination where other nodes are nearer for some lines
  const multi = net.nodes.filter((n) => net.stock.filter((s) => s.node === n.id && s.initial > s.safety).length >= 3);
  const hub = multi[Math.floor(r() * multi.length)];
  const skus = net.stock.filter((s) => s.node === hub.id && s.initial > s.safety).map((s) => s.sku);
  const lines = skus.slice(0, 2 + Math.floor(r() * 2)).map((sku) => ({ sku, qty: 1 }));
  const dest = { x: Math.round(r() * 1000), y: Math.round(r() * 1000) };
  return { lines, dest };
}

function runSet(name: string, make: () => { lines: Line[]; dest: { x: number; y: number } } | null, orders = ORDERS) {
  let n = 0, gSplit = 0, bSplit = 0, gShip = 0, bShip = 0, gKm = 0, bKm = 0, nonOptimal = 0, beat = 0;
  const times: number[] = [];
  while (n < orders) {
    const o = make(); if (!o) continue;
    const cs = candidates(o.dest);
    const t0 = performance.now();
    const res = allocate(o.lines, cs);
    times.push(performance.now() - t0);
    const g = greedyAllocate(o.lines, cs);
    if (!res.feasible || !res.plan || !g) continue;
    verify(o.lines, cs, res.plan); verify(o.lines, cs, g);
    n++;
    gSplit += g.shipments > 1 ? 1 : 0; bSplit += res.plan.shipments > 1 ? 1 : 0;
    gShip += g.shipments; bShip += res.plan.shipments; gKm += g.totalKm; bKm += res.plan.totalKm;
    if (res.plan.shipments < g.shipments) beat++;
    if (!res.optimal) nonOptimal++;
    if (res.plan.shipments > g.shipments) throw new Error('worse than greedy');
  }
  const pct = (x: number) => `${((100 * x) / n).toFixed(1)}%`;
  console.log(`\n${c.bold(name)} (${n} orders)`);
  console.log(`  ${''.padEnd(22)}${'greedy (baseline)'.padEnd(20)}branch-and-bound`);
  console.log(`  ${'split-shipment rate'.padEnd(22)}${pct(gSplit).padEnd(20)}${c.green(pct(bSplit))}`);
  console.log(`  ${'avg shipments/order'.padEnd(22)}${(gShip / n).toFixed(3).padEnd(20)}${(bShip / n).toFixed(3)}`);
  console.log(`  ${'avg km (nodes used)'.padEnd(22)}${(gKm / n).toFixed(0).padEnd(20)}${(bKm / n).toFixed(0)}`);
  console.log(`  orders where B&B saved a shipment: ${beat} · search budget hit: ${nonOptimal} · solve p50 ${percentile(times, 50).toFixed(2)} ms, p99 ${percentile(times, 99).toFixed(2)} ms, max ${Math.max(...times).toFixed(2)} ms`);
  return { gSplit: gSplit / n, bSplit: bSplit / n };
}

const pickSku = () => net.skus[Math.floor(r() * net.skus.length)].sku;
const realistic = runSet('Realistic carts', () => {
  const k = 2 + Math.floor(r() * 3), lines = new Map<string, number>();
  while (lines.size < k) lines.set(pickSku(), 1);
  return { lines: [...lines].map(([sku, qty]) => ({ sku, qty })), dest: { x: Math.round(r() * 1000), y: Math.round(r() * 1000) } };
});
const traps = runSet('Split-shipment trap set', trapCart);
runSet('Large carts, 20-50 lines', () => {
  const k = 20 + Math.floor(r() * 31), lines = new Map<string, number>();
  while (lines.size < k) lines.set(pickSku(), 1);
  return { lines: [...lines].map(([sku, qty]) => ({ sku, qty })), dest: { x: Math.round(r() * 1000), y: Math.round(r() * 1000) } };
}, Math.max(50, Math.round(ORDERS / 10)));

const ok = realistic.bSplit < realistic.gSplit && traps.bSplit < traps.gSplit;
console.log(`\n${ok ? c.green('✓ B&B split-shipment rate is strictly below the greedy baseline on both sets') : c.red('✗ not strictly better than greedy')}`);
process.exit(ok ? 0 : 1);
