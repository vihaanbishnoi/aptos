/**
 * Independent validation of the allocator against a brute-force oracle.
 *
 *   tsx src/alloc-oracle.ts [--n 3000] [--seed 7]
 *
 * Nothing here trusts the allocator's own bookkeeping:
 *  - sellable units are recomputed from raw shelf rows (on shelf - safety stock);
 *  - the oracle enumerates node subsets by size, so the first size with a
 *    feasible subset IS the minimum number of shipments, and the least km among
 *    those subsets is the optimum (exact, no search heuristics shared);
 *  - every plan is re-checked: exact quantities, per-(node, sku) units within
 *    sellable, shipments and km recomputed;
 *  - the greedy baseline gets the very same candidate objects, and a second,
 *    stronger baseline (greedy set cover) shows the gain is not only against a
 *    weak strawman;
 *  - every explanation document is checked against the plan and the inputs.
 *
 * Sets: random small networks (quantity splitting, safety stock, duplicate cart
 * lines, equal distances), adversarial traps, the seeded network with realistic
 * and large carts, and tight search budgets on hard instances.
 */
import { allocate, greedyAllocate, distanceKm, type Candidate, type Line, type Plan, type AllocationResult } from '../../app/src/allocation/allocator.js';
import { explainDoc } from '../../app/src/inventory/reserve.js';
import { generate } from './seed.js';
import { rng, arg, percentile, c } from './util.js';

const N = Number(arg('n', '3000'));
const r = rng(Number(arg('seed', '7')));
const int = (lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
const pick = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)];
const EPS = 1e-6;

interface Row { node: string; sku: string; onShelf: number; safety: number }
interface Inst { nodes: { id: string; x: number; y: number }[]; rows: Row[]; lines: Line[]; dest: { x: number; y: number } }

// ---------------------------------------------------------------- inputs
/** What the allocator is given, built the way loadCandidates builds it (rows with units on the shelf). */
function candidatesOf(inst: Inst): Candidate[] {
  const pos = new Map(inst.nodes.map((n) => [n.id, n]));
  const skus = new Set(inst.lines.map((l) => l.sku));
  const m = new Map<string, Candidate>();
  for (const row of inst.rows) {
    if (!skus.has(row.sku) || row.onShelf <= 0) continue;
    let cd = m.get(row.node);
    if (!cd) { const n = pos.get(row.node)!; cd = { nodeId: row.node, distKm: distanceKm(n, inst.dest), sellable: {}, safetyHeld: {} }; m.set(row.node, cd); }
    if (row.onShelf > row.safety) cd.sellable[row.sku] = row.onShelf - row.safety;
    if (row.safety > 0) cd.safetyHeld![row.sku] = Math.min(row.safety, row.onShelf);
  }
  return [...m.values()];
}
/** The oracle's own view: units online may take, from the raw rows. */
function sellableOf(inst: Inst) {
  const s = new Map<string, number>();
  for (const row of inst.rows) s.set(`${row.node}|${row.sku}`, Math.max(0, row.onShelf - row.safety));
  return (node: string, sku: string) => s.get(`${node}|${sku}`) ?? 0;
}
const merge = (lines: Line[]) => {
  const m = new Map<string, number>();
  for (const l of lines) m.set(l.sku, (m.get(l.sku) ?? 0) + l.qty);
  return [...m].map(([sku, qty]) => ({ sku, qty }));
};

// ---------------------------------------------------------------- oracle
interface Opt { shipments: number; km: number; tieIds: string; enumerated: number }
function* combos(n: number, k: number, start = 0, acc: number[] = []): Generator<number[]> {
  if (acc.length === k) { yield acc; return; }
  for (let i = start; i <= n - (k - acc.length); i++) { acc.push(i); yield* combos(n, k, i + 1, acc); acc.pop(); }
}
function oracle(inst: Inst, cap = 3_000_000): Opt | null | 'too_big' {
  const lines = merge(inst.lines);
  const sell = sellableOf(inst);
  const dist = new Map(candidatesOf(inst).map((cd) => [cd.nodeId, cd.distKm]));
  // a node with no sellable unit of any cart SKU is never in a minimum-size cover
  const nodes = inst.nodes.map((n) => n.id).filter((id) => lines.some((l) => sell(id, l.sku) > 0));
  for (const l of lines) if (nodes.reduce((s, id) => s + sell(id, l.sku), 0) < l.qty) return null;
  let enumerated = 0;
  for (let k = 1; k <= nodes.length; k++) {
    let best: Opt | null = null;
    for (const idx of combos(nodes.length, k)) {
      if (++enumerated > cap) return 'too_big';
      const set = idx.map((i) => nodes[i]);
      if (!lines.every((l) => set.reduce((s, id) => s + sell(id, l.sku), 0) >= l.qty)) continue;
      const km = Math.round(set.reduce((s, id) => s + dist.get(id)!, 0) * 1000) / 1000;
      const ids = [...set].sort().join(',');
      if (!best || km < best.km - EPS || (Math.abs(km - best.km) < EPS && ids < best.tieIds)) best = { shipments: k, km, tieIds: ids, enumerated: 0 };
    }
    if (best) return { ...best, enumerated };
  }
  return null;
}

/** A stronger baseline: repeatedly take the node that covers the most outstanding units (ties: nearer). */
function setCoverGreedy(lines: Line[], cs: Candidate[]): { shipments: number; km: number } | null {
  const rem = new Map(merge(lines).map((l) => [l.sku, l.qty]));
  const left = [...cs]; let km = 0, ships = 0;
  while ([...rem.values()].some((q) => q > 0)) {
    let bi = -1, bc = 0;
    left.forEach((cd, i) => {
      const cov = [...rem].reduce((s, [sku, q]) => s + Math.min(q, cd.sellable[sku] ?? 0), 0);
      if (cov > bc || (cov === bc && cov > 0 && cd.distKm < left[bi].distKm)) { bi = i; bc = cov; }
    });
    if (bi < 0) return null;
    const cd = left.splice(bi, 1)[0];
    for (const [sku, q] of rem) rem.set(sku, q - Math.min(q, cd.sellable[sku] ?? 0));
    km += cd.distKm; ships++;
  }
  return { shipments: ships, km: Math.round(km * 1000) / 1000 };
}

// ---------------------------------------------------------------- checks
const problems = new Map<string, { n: number; example?: unknown }>();
function problem(kind: string, example: unknown) {
  const p = problems.get(kind) ?? { n: 0 };
  p.n++; p.example ??= example; problems.set(kind, p);
}

/** Re-check a plan from scratch against the raw rows. */
function validPlan(inst: Inst, p: Plan, lines: Line[], who: string): boolean {
  const sell = sellableOf(inst);
  const dist = new Map(candidatesOf(inst).map((cd) => [cd.nodeId, cd.distKm]));
  const per = new Map<string, number>();
  for (const a of p.assignments) {
    if (!(a.qty > 0)) { problem(`${who}: assignment of 0 or fewer units`, a); return false; }
    per.set(`${a.nodeId}|${a.sku}`, (per.get(`${a.nodeId}|${a.sku}`) ?? 0) + a.qty);
  }
  for (const [k, q] of per) {
    const [node, sku] = k.split('|');
    if (q > sell(node, sku)) { problem(`${who}: takes more than is sellable (safety stock or shelf)`, { node, sku, q, sellable: sell(node, sku), lines: inst.lines }); return false; }
  }
  for (const l of merge(lines)) {
    const got = p.assignments.filter((a) => a.sku === l.sku).reduce((s, a) => s + a.qty, 0);
    if (got !== l.qty) { problem(`${who}: does not deliver exactly the quantity ordered`, { sku: l.sku, want: l.qty, got, lines }); return false; }
  }
  if (p.assignments.some((a) => !lines.some((l) => l.sku === a.sku))) { problem(`${who}: ships a SKU not in the cart`, p); return false; }
  const used = [...new Set(p.assignments.map((a) => a.nodeId))].sort();
  if (used.join() !== [...p.nodes].sort().join() || p.shipments !== used.length) { problem(`${who}: nodes/shipments do not match its assignments`, p); return false; }
  const km = Math.round(used.reduce((s, id) => s + dist.get(id)!, 0) * 1000) / 1000;
  if (Math.abs(km - p.totalKm) > EPS) { problem(`${who}: total km does not match its nodes`, { km, said: p.totalKm }); return false; }
  return true;
}

const lexWorse = (a: { shipments: number; km: number }, b: { shipments: number; km: number }) =>
  a.shipments > b.shipments || (a.shipments === b.shipments && a.km > b.km + EPS);

/** Every statement in the explanation document, checked against the plan and the inputs. */
function checkExplanation(inst: Inst, res: AllocationResult, cs: Candidate[], opt: Opt | null) {
  const plan = res.plan!, g = res.greedy!;
  const doc = explainDoc(res, cs, 1) as any;
  const dist = new Map(cs.map((cd) => [cd.nodeId, cd]));
  const lines = merge(inst.lines);
  const bad = (what: string, ex: unknown) => problem(`explanation: ${what}`, ex);
  if (doc.chosen.map((x: any) => x.node).join() !== plan.nodes.join()) bad('chosen nodes differ from the plan', doc.chosen);
  for (const ch of doc.chosen) {
    if (Math.abs(ch.km - dist.get(ch.node)!.distKm) > EPS) bad('chosen km is not the node distance', ch);
    const mine = plan.assignments.filter((a) => a.nodeId === ch.node);
    if (JSON.stringify(ch.lines) !== JSON.stringify(mine)) bad('chosen lines differ from the plan', ch);
    if (ch.reason === 'covers_multiple_lines' && new Set(mine.map((a) => a.sku)).size < 2) bad('"covers_multiple_lines" on a node with one SKU', ch);
    if (mine.length === 1) {
      const a = mine[0];
      const nearer = cs.find((o) => !plan.nodes.includes(o.nodeId) && o.distKm < ch.km - EPS && (o.sellable[a.sku] ?? 0) >= a.qty);
      if (ch.reason === 'only_or_nearest_cover' && nearer) bad('"only_or_nearest_cover", but an unused nearer node could ship that line', { ch, nearer: nearer.nodeId, optimal: res.optimal });
      if (ch.reason === 'best_found_within_search_budget' && (!nearer || res.optimal)) bad('"best_found_within_search_budget" is not true', { ch, optimal: res.optimal });
      if (nearer && res.optimal) bad('proven-optimal plan ships a line from a farther node than an unused one that could', ch);
    } else if (ch.reason !== 'covers_multiple_lines') bad('a node with several lines is not "covers_multiple_lines"', ch);
  }
  if (doc.shipments !== plan.shipments || Math.abs(doc.total_km - plan.totalKm) > EPS) bad('shipments/km differ from the plan', doc);
  if (doc.greedy.nodes.join() !== g.nodes.join() || doc.greedy.shipments !== g.shipments || Math.abs(doc.greedy.total_km - g.totalKm) > EPS) bad('greedy summary differs from the greedy plan', doc.greedy);
  const beat = lexWorse({ shipments: g.shipments, km: g.totalKm }, { shipments: plan.shipments, km: plan.totalKm });
  if (doc.beat_greedy !== beat) bad('beat_greedy is wrong', { doc: doc.beat_greedy, beat });
  if (doc.optimal !== res.optimal) bad('optimal flag differs from the search', doc.optimal);
  if (doc.optimal && opt && (plan.shipments !== opt.shipments || Math.abs(plan.totalKm - opt.km) > EPS)) bad('says optimal but is not', { plan, opt });
  if (doc.search_stopped_by !== res.stoppedBy) bad('search_stopped_by differs', doc.search_stopped_by);
  if (doc.candidates_considered !== cs.filter((cd) => Object.keys(cd.sellable).length > 0).length) bad('candidates_considered is wrong', doc.candidates_considered);
  // nearest_rejected: the nearest unused candidates, each reason true
  const unused = cs.filter((cd) => !plan.nodes.includes(cd.nodeId)).sort((a, b) => a.distKm - b.distKm);
  const listed: any[] = doc.nearest_rejected;
  if (listed.length !== Math.min(5, unused.length)) bad('nearest_rejected has the wrong length', listed.length);
  if (listed.length && unused.length > listed.length) {
    const far = Math.max(...listed.map((x) => x.km));
    if (unused.some((u) => u.distKm < far - EPS && !listed.some((x) => x.node === u.nodeId))) bad('a nearer unused node is missing from nearest_rejected', listed);
  }
  for (const x of listed) {
    const cd = dist.get(x.node)!;
    if (plan.nodes.includes(x.node)) bad('a chosen node is listed as rejected', x);
    const blocked = lines.filter((l) => (cd.sellable[l.sku] ?? 0) < l.qty && (cd.sellable[l.sku] ?? 0) + (cd.safetyHeld?.[l.sku] ?? 0) >= l.qty).map((l) => l.sku).sort();
    const useful = lines.some((l) => (cd.sellable[l.sku] ?? 0) > 0);
    switch (x.reason) {
      case 'greedy_pick_would_split_shipment':
        if (!g.nodes.includes(x.node)) bad('"greedy pick" on a node greedy did not pick', x);
        if (g.shipments <= plan.shipments) bad('"greedy_pick_would_split_shipment", but greedy ships no more parcels than the plan', { x, greedy: g.shipments, plan: plan.shipments });
        break;
      case 'greedy_pick_costs_more_km':
        if (!g.nodes.includes(x.node) || g.shipments !== plan.shipments || !(g.totalKm > plan.totalKm + EPS)) bad('"greedy_pick_costs_more_km" is not true', x);
        break;
      case 'safety_stock_reserved_for_stores':
        if (!blocked.length || JSON.stringify(x.safety_blocked_skus) !== JSON.stringify(blocked)) bad('safety-stock reason without (or with other) safety-blocked lines', { x, blocked });
        break;
      case 'no_sellable_stock_for_cart':
        if (useful) bad('"no_sellable_stock_for_cart" on a node that has some', x);
        break;
      case 'not_needed_for_min_shipments':
      case 'not_used_by_best_plan_found':
        if (!useful) bad(`"${x.reason}" on a node with nothing sellable for this cart`, x);
        if (blocked.length) bad(`"${x.reason}" hides a safety-stock block`, x);
        if ((x.reason === 'not_needed_for_min_shipments') !== res.optimal) bad(`"${x.reason}" does not match whether the search finished`, x);
        break;
      default: bad(`unknown reason ${x.reason}`, x);
    }
  }
}

// ---------------------------------------------------------------- instance generators
function randomInst(opts: { nodes: [number, number]; skus: [number, number]; lines: [number, number]; qty: [number, number]; shelf: [number, number]; density: number; tieDist?: boolean }): Inst {
  const nn = int(...opts.nodes), ns = int(...opts.skus);
  const nodes = Array.from({ length: nn }, (_, i) => ({ id: `N${String(i).padStart(2, '0')}`, x: opts.tieDist ? int(0, 3) * 10 : int(0, 100), y: opts.tieDist ? 0 : int(0, 100) }));
  const skus = Array.from({ length: ns }, (_, i) => `S${i}`);
  const rows: Row[] = [];
  for (const n of nodes) for (const s of skus) if (r() < opts.density) rows.push({ node: n.id, sku: s, onShelf: int(...opts.shelf), safety: r() < 0.35 ? int(1, 3) : 0 });
  const lines: Line[] = Array.from({ length: int(...opts.lines) }, () => ({ sku: pick(skus), qty: int(...opts.qty) })); // duplicates allowed
  return { nodes, rows, lines, dest: { x: opts.tieDist ? 0 : int(0, 100), y: opts.tieDist ? 0 : int(0, 100) } };
}
/** Greedy's classic failure: each line's nearest node is a different small store; one farther hub has it all. */
function trapInst(): Inst {
  const k = int(2, 5);
  const nodes = [{ id: 'HUB', x: 60 + int(0, 30), y: 0 }, ...Array.from({ length: k }, (_, i) => ({ id: `ST${i}`, x: 5 + i * 3, y: int(0, 5) })), { id: 'FAR', x: 200, y: 200 }];
  const rows: Row[] = []; const lines: Line[] = [];
  for (let i = 0; i < k; i++) {
    const q = int(1, 3);
    lines.push({ sku: `S${i}`, qty: q });
    rows.push({ node: `ST${i}`, sku: `S${i}`, onShelf: q + int(0, 2), safety: 0 });
    rows.push({ node: 'HUB', sku: `S${i}`, onShelf: q + int(0, 2), safety: r() < 0.3 ? 1 : 0 });
    if (r() < 0.5) rows.push({ node: 'FAR', sku: `S${i}`, onShelf: 9, safety: 0 });
  }
  // a quantity trap: the nearest node holds one unit short, the hub holds the rest only above safety
  if (r() < 0.5) { const s = `S${int(0, k - 1)}`; rows.push({ node: 'NEAR', sku: s, onShelf: 1, safety: 0 }); nodes.push({ id: 'NEAR', x: 1, y: 1 }); }
  return { nodes, rows, lines, dest: { x: 0, y: 0 } };
}
/** The seeded network the live system uses, with realistic or large carts. */
const net = generate(42);
function seededInst(nLines: [number, number], qty: [number, number]): Inst {
  const skus = [...new Set(net.stock.map((s) => s.sku))];
  const lines = Array.from({ length: int(...nLines) }, () => ({ sku: pick(skus), qty: int(...qty) }));
  return {
    nodes: net.nodes.map((n) => ({ id: n.id, x: n.x, y: n.y })),
    rows: net.stock.map((s) => ({ node: s.node, sku: s.sku, onShelf: s.initial, safety: s.safety })),
    lines, dest: { x: int(0, 1000), y: int(0, 1000) },
  };
}

// ---------------------------------------------------------------- runner
interface Tally {
  n: number; infeasible: number; tooBig: number; optimal: number; flaggedOptimal: number; stopped: number;
  tieMismatch: number; gShip: number; scShip: number; bShip: number; oShip: number; gKm: number; bKm: number;
  gSplit: number; bSplit: number; beatG: number; kmWorseThanG: number; kmBetterThanG: number; worseThanSC: number;
  dupGreedyInvalid: number; times: number[];
}
const tally = (): Tally => ({ n: 0, infeasible: 0, tooBig: 0, optimal: 0, flaggedOptimal: 0, stopped: 0, tieMismatch: 0, gShip: 0, scShip: 0, bShip: 0, oShip: 0, gKm: 0, bKm: 0, gSplit: 0, bSplit: 0, beatG: 0, kmWorseThanG: 0, kmBetterThanG: 0, worseThanSC: 0, dupGreedyInvalid: 0, times: [] });

function runOne(t: Tally, inst: Inst, budget: { exp?: number; ms?: number } = {}, oracleCap?: number) {
  const cs = candidatesOf(inst);
  const lines = merge(inst.lines);
  const t0 = performance.now();
  const res = allocate(inst.lines, cs, budget.exp ?? 20000, budget.ms ?? 25);
  t.times.push(performance.now() - t0);
  const opt = oracle(inst, oracleCap);
  if (opt === null) {
    if (res.feasible) problem('allocator says feasible, oracle says no cover exists', inst.lines);
    t.infeasible++; return;
  }
  if (!res.feasible || !res.plan) { problem('allocator says infeasible, oracle found a cover', { lines: inst.lines, opt }); return; }
  t.n++;
  const plan = res.plan;
  validPlan(inst, plan, inst.lines, 'allocator');
  // identical inputs: the greedy inside allocate() is the baseline run on the same candidate objects
  const gExt = greedyAllocate(lines, cs)!;
  const norm = (p: Plan | null) => p && JSON.stringify({ ...p, assignments: [...p.assignments].sort((a, b) => (a.sku + a.nodeId < b.sku + b.nodeId ? -1 : 1)) });
  if (norm(res.greedy) !== norm(gExt)) problem('greedy inside allocate() differs from greedy on the same inputs', { inside: res.greedy, outside: gExt });
  validPlan(inst, gExt, inst.lines, 'greedy');
  // the exported greedy, called with the raw (unmerged) cart
  if (inst.lines.length !== lines.length) {
    const raw = greedyAllocate(inst.lines, cs);
    if (raw && !validPlan(inst, raw, inst.lines, 'greedy on an unmerged cart')) t.dupGreedyInvalid++;
  }
  const sc = setCoverGreedy(inst.lines, cs)!;
  if (res.stoppedBy) t.stopped++;
  if (res.optimal) t.flaggedOptimal++;
  if (res.stoppedBy && res.optimal) problem('stoppedBy set but optimal=true', res.stoppedBy);
  if (!res.stoppedBy && !res.optimal) problem('optimal=false without a stop reason', res);
  if (lexWorse({ shipments: plan.shipments, km: plan.totalKm }, { shipments: gExt.shipments, km: gExt.totalKm })) problem('plan worse than greedy', { plan, gExt });
  if (opt !== 'too_big') {
    t.oShip += opt.shipments;
    const isOpt = plan.shipments === opt.shipments && Math.abs(plan.totalKm - opt.km) < EPS;
    if (isOpt) { t.optimal++; if (plan.nodes.join(',') !== opt.tieIds) t.tieMismatch++; }
    if (res.optimal && !isOpt) problem('claims optimal, oracle disagrees', { lines: inst.lines, plan: [plan.shipments, plan.totalKm], opt });
    if (plan.shipments < opt.shipments || (plan.shipments === opt.shipments && plan.totalKm < opt.km - EPS)) problem('better than the oracle optimum (oracle or checker bug)', { plan, opt });
  } else t.tooBig++;
  t.gShip += gExt.shipments; t.scShip += sc.shipments; t.bShip += plan.shipments; t.gKm += gExt.totalKm; t.bKm += plan.totalKm;
  t.gSplit += gExt.shipments > 1 ? 1 : 0; t.bSplit += plan.shipments > 1 ? 1 : 0;
  if (plan.shipments < gExt.shipments) t.beatG++;
  if (plan.totalKm > gExt.totalKm + EPS) t.kmWorseThanG++;
  if (plan.totalKm < gExt.totalKm - EPS) t.kmBetterThanG++;
  if (lexWorse({ shipments: plan.shipments, km: plan.totalKm }, sc)) t.worseThanSC++;
  checkExplanation(inst, res, cs, opt === 'too_big' ? null : opt);
}

const results: Record<string, unknown> = {};
function report(name: string, t: Tally) {
  const pct = (x: number, d = t.n) => (d ? `${((100 * x) / d).toFixed(1)}%` : '-');
  const checked = t.n - t.tooBig;
  const ms = (p: number) => percentile(t.times, p).toFixed(3);
  console.log(`\n${c.bold(name)}: ${t.n} feasible carts (${t.infeasible} infeasible, both sides agreed)`);
  console.log(`  optimal (matches brute force)      ${pct(t.optimal, checked)} of ${checked}${t.tooBig ? c.dim(`  (${t.tooBig} too big to enumerate)`) : ''}; same tie-break ids ${pct(t.optimal - t.tieMismatch, t.optimal)}`);
  console.log(`  search stopped by a budget         ${pct(t.stopped)}   (flagged optimal ${pct(t.flaggedOptimal)})`);
  console.log(`  avg shipments  greedy ${(t.gShip / t.n).toFixed(3)}   set-cover greedy ${(t.scShip / t.n).toFixed(3)}   allocator ${(t.bShip / t.n).toFixed(3)}${checked === t.n ? `   oracle ${(t.oShip / t.n).toFixed(3)}` : ''}`);
  console.log(`  split-shipment rate                greedy ${pct(t.gSplit)} -> ${pct(t.bSplit)}   fewer parcels than greedy on ${pct(t.beatG)}`);
  console.log(`  km vs greedy                       more on ${pct(t.kmWorseThanG)}, less on ${pct(t.kmBetterThanG)}; total ${t.gKm.toFixed(0)} -> ${t.bKm.toFixed(0)} km (${(((t.bKm - t.gKm) / t.gKm) * 100).toFixed(1)}%)`);
  console.log(`  worse than set-cover greedy        ${t.worseThanSC}${t.dupGreedyInvalid ? c.red(`   greedy invalid on unmerged carts: ${t.dupGreedyInvalid}`) : ''}`);
  console.log(`  allocate() ms   p50 ${ms(50)}  p95 ${ms(95)}  p99 ${ms(99)}  max ${Math.max(...t.times).toFixed(3)}`);
  results[name] = { carts: t.n, optimal_rate: checked ? t.optimal / checked : null, stopped_rate: t.stopped / t.n, avg_shipments: { greedy: t.gShip / t.n, set_cover: t.scShip / t.n, allocator: t.bShip / t.n }, split_rate: { greedy: t.gSplit / t.n, allocator: t.bSplit / t.n }, km_change: (t.bKm - t.gKm) / t.gKm, ms: { p50: percentile(t.times, 50), p95: percentile(t.times, 95), p99: percentile(t.times, 99) } };
}

// 1) random small networks (exact oracle on every cart)
let t = tally();
for (let i = 0; i < N; i++) runOne(t, randomInst({ nodes: [3, 10], skus: [2, 6], lines: [1, 5], qty: [1, 4], shelf: [0, 5], density: 0.55 }));
report('Random small networks (quantity splitting, safety stock, duplicate lines)', t);
t = tally();
for (let i = 0; i < Math.round(N / 3); i++) runOne(t, randomInst({ nodes: [4, 9], skus: [2, 4], lines: [1, 4], qty: [1, 3], shelf: [1, 4], density: 0.7, tieDist: true }));
report('Equal distances (tie-breaks)', t);
t = tally();
for (let i = 0; i < Math.round(N / 3); i++) runOne(t, trapInst());
report('Adversarial traps (nearest-per-line splits, one-short nearest node)', t);
// 2) the seeded network
t = tally();
for (let i = 0; i < N; i++) runOne(t, seededInst([2, 4], [1, 2]));
report('Seeded network, realistic 2-4 line carts', t);
t = tally();
for (let i = 0; i < Math.max(60, N / 50); i++) runOne(t, seededInst([20, 50], [1, 2]), {}, 2_000_000);
report('Seeded network, large 20-50 line carts', t);
// 3) search-bound exhaustion: hard instances, shrinking step budgets (no time budget, so runs are deterministic)
console.log(`\n${c.bold('Search budget exhaustion')} (hard instances: 12-18 nodes, sparse stock, 5-9 lines)`);
const hard = Array.from({ length: Math.round(N / 10) }, () => randomInst({ nodes: [12, 18], skus: [6, 10], lines: [5, 9], qty: [1, 4], shelf: [0, 4], density: 0.3 }));
const budgets: Record<string, unknown> = {};
for (const exp of [1, 8, 64, 512, 4096, 20000]) {
  const tb = tally();
  for (const inst of hard) runOne(tb, inst, { exp, ms: Infinity });
  const checked = tb.n - tb.tooBig;
  console.log(`  max ${String(exp).padStart(5)} steps: stopped ${((100 * tb.stopped) / tb.n).toFixed(1).padStart(5)}%   optimal anyway ${((100 * tb.optimal) / checked).toFixed(1).padStart(5)}%   avg shipments ${(tb.bShip / tb.n).toFixed(3)} (greedy ${(tb.gShip / tb.n).toFixed(3)}, oracle ${(tb.oShip / checked).toFixed(3)})`);
  budgets[exp] = { stopped: tb.stopped / tb.n, optimal: tb.optimal / checked };
}
// the time budget: a 50-line cart with the clock nearly exhausted
{
  const tb = tally();
  for (let i = 0; i < 30; i++) runOne(tb, seededInst([50, 50], [1, 3]), { exp: 1e9, ms: 0.05 }, 1);
  console.log(`  0.05 ms time budget on 50-line carts: stopped by time ${tb.stopped}/${tb.n}, every plan valid and no worse than greedy`);
}
results.budgets = budgets;

console.log();
if (problems.size === 0) console.log(c.green('✓ no discrepancy: every plan valid, never worse than greedy, optimal whenever it says so, every explanation accurate'));
else for (const [k, v] of problems) console.log(c.red(`✗ ${k}: ${v.n}`), c.dim(JSON.stringify(v.example).slice(0, 400)));
results.problems = Object.fromEntries([...problems].map(([k, v]) => [k, v.n]));
import('node:fs').then((fs) => { fs.mkdirSync('out', { recursive: true }); fs.writeFileSync('out/alloc-oracle.json', JSON.stringify(results, null, 2)); });
process.exitCode = problems.size ? 1 : 0;
