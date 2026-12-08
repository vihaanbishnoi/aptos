/**
 * Fulfilment-node allocation: a capacitated set-cover problem.
 *
 * Objective (lexicographic): 1) fewest distinct nodes (= shipments),
 *                            2) smallest total distance of the nodes used,
 *                            3) deterministic tie-break on sorted node ids.
 *
 * Approach: depth-first branch-and-bound, seeded with the better of two greedy
 * plans (nearest node per line, and greedy set cover), so the result is never
 * worse than either. The search has two budgets: `maxExpansions`
 * search nodes and `maxMs` of wall time (the solve runs on the event loop, so its
 * time is bounded, not only its steps). If either runs out we return the best
 * plan found and flag optimal=false.
 *
 * Once a node is chosen it is filled as much as possible: cost is per node,
 * not per unit, so taking more from an already-chosen node never hurts.
 */

export interface Line { sku: string; qty: number }
export interface Candidate {
  nodeId: string;
  distKm: number;
  /** units sellable online = initial - reserved - sold - safety (only > 0 entries) */
  sellable: Record<string, number>;
  /** units on the shelf that online orders may not use (safety stock); explanation only */
  safetyHeld?: Record<string, number>;
}
export interface Assignment { sku: string; nodeId: string; qty: number }
export interface Plan {
  assignments: Assignment[];
  nodes: string[];
  shipments: number;
  totalKm: number;
}
export interface AllocationResult {
  feasible: boolean;
  plan: Plan | null;
  greedy: Plan | null;
  optimal: boolean;
  expansions: number;
  /** which budget stopped the search, if any */
  stoppedBy: 'expansions' | 'time' | null;
  elapsedMs: number;
  shortSkus: string[];
}

const round = (km: number) => Math.round(km * 1000) / 1000;

function planOf(chosen: Candidate[], lines: Line[]): Plan {
  // Fill lines from chosen nodes, nearest first (deterministic).
  const order = [...chosen].sort((a, b) => a.distKm - b.distKm || cmp(a.nodeId, b.nodeId));
  const assignments: Assignment[] = [];
  for (const line of lines) {
    let need = line.qty;
    for (const c of order) {
      if (need === 0) break;
      const take = Math.min(need, c.sellable[line.sku] ?? 0);
      if (take > 0) { assignments.push({ sku: line.sku, nodeId: c.nodeId, qty: take }); need -= take; }
    }
  }
  const used = [...new Set(assignments.map((a) => a.nodeId))].sort(cmp);
  const km = round(order.filter((c) => used.includes(c.nodeId)).reduce((s, c) => s + c.distKm, 0));
  return { assignments, nodes: used, shipments: used.length, totalKm: km };
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** true if plan a is strictly better than plan b */
export function better(a: Plan, b: Plan | null): boolean {
  if (!b) return true;
  if (a.shipments !== b.shipments) return a.shipments < b.shipments;
  if (a.totalKm !== b.totalKm) return a.totalKm < b.totalKm;
  return a.nodes.join(',') < b.nodes.join(',');
}

/** One line per SKU (quantities summed), sorted: a cart may name a SKU twice. */
export function mergeLines(rawLines: Line[]): Line[] {
  const merged = new Map<string, number>();
  for (const l of rawLines) merged.set(l.sku, (merged.get(l.sku) ?? 0) + l.qty);
  return [...merged].map(([sku, qty]) => ({ sku, qty })).sort((a, b) => cmp(a.sku, b.sku));
}

/** Baseline: for each line, take from the nearest nodes that have it ("nearest node per line"). */
export function greedyAllocate(rawLines: Line[], candidates: Candidate[]): Plan | null {
  const lines = mergeLines(rawLines); // else two lines of one SKU could both count the same units
  const byDist = [...candidates].sort((a, b) => a.distKm - b.distKm || cmp(a.nodeId, b.nodeId));
  // the nodes holding each cart SKU, nearest first (one pass over what each node holds)
  const holders = new Map<string, Candidate[]>(lines.map((l) => [l.sku, []]));
  for (const c of byDist) for (const sku in c.sellable) if (c.sellable[sku] > 0) holders.get(sku)?.push(c);
  const chosen = new Map<string, Candidate>();
  for (const line of lines) {
    let need = line.qty;
    // prefer the nearest node that can fill the whole line, else fill progressively
    const whole = holders.get(line.sku)!.find((c) => c.sellable[line.sku] >= need);
    if (whole) { chosen.set(whole.nodeId, whole); continue; }
    for (const c of holders.get(line.sku)!) {
      if (need === 0) break;
      const have = c.sellable[line.sku] ?? 0;
      if (have > 0) { chosen.set(c.nodeId, c); need -= Math.min(need, have); }
    }
    if (need > 0) return null;
  }
  return planOf([...chosen.values()], lines);
}

/**
 * A second seed for the bound (not the baseline): repeatedly take the node that
 * covers the most outstanding units, nearer first on ties. On big carts it is
 * often far better than nearest-per-line, so a search cut short by its budget
 * still returns at least this.
 */
function coverGreedy(lines: Line[], candidates: Candidate[]): Plan | null {
  const rem = new Map(lines.map((l) => [l.sku, l.qty]));
  let open = lines.reduce((s, l) => s + l.qty, 0);
  // each node's cart SKUs, listed once: most nodes hold a few of a big cart's SKUs
  const left = candidates.map((c) => ({ c, has: Object.keys(c.sellable).filter((sku) => rem.has(sku) && c.sellable[sku] > 0).map((sku) => [sku, c.sellable[sku]] as const) }));
  const chosen: Candidate[] = [];
  while (open > 0) {
    let bi = -1, bc = 0;
    for (let i = 0; i < left.length; i++) {
      let cov = 0;
      for (const [sku, q] of left[i].has) cov += Math.min(q, rem.get(sku)!);
      if (cov > bc) { bi = i; bc = cov; }   // candidates are sorted nearest first, so ties keep the nearer
    }
    if (bi < 0) return null;
    const { c, has } = left.splice(bi, 1)[0];
    chosen.push(c);
    for (const [sku, q] of has) { const t = Math.min(q, rem.get(sku)!); rem.set(sku, rem.get(sku)! - t); open -= t; }
  }
  return planOf(chosen, lines);
}

export function allocate(rawLines: Line[], candidates: Candidate[], maxExpansions = 20000, maxMs = 25): AllocationResult {
  const t0 = performance.now();
  const lines = mergeLines(rawLines);

  // One pass over what each node actually holds (a few SKUs), not over nodes x cart lines:
  // per-SKU candidate lists (nearest first), the units on offer, and the nodes worth considering.
  const sorted = [...candidates].sort((a, b) => a.distKm - b.distKm || cmp(a.nodeId, b.nodeId));
  const bySku = new Map<string, Candidate[]>(lines.map((l) => [l.sku, []]));
  const offered = new Map<string, number>(lines.map((l) => [l.sku, 0]));
  const useful: Candidate[] = [];
  for (const c of sorted) {
    let any = false;
    for (const sku in c.sellable) {
      const list = bySku.get(sku);
      if (!list || !(c.sellable[sku] > 0)) continue;
      list.push(c); offered.set(sku, offered.get(sku)! + c.sellable[sku]); any = true;
    }
    if (any) useful.push(c);
  }
  const shortSkus = lines.filter((l) => offered.get(l.sku)! < l.qty).map((l) => l.sku);
  if (shortSkus.length) {
    return { feasible: false, plan: null, greedy: null, optimal: true, expansions: 0, stoppedBy: null, elapsedMs: performance.now() - t0, shortSkus };
  }

  const greedy = greedyAllocate(lines, useful);
  // the bound starts from the better of the two greedy plans; `greedy` stays the baseline we report against
  const cover = coverGreedy(lines, useful);
  let best: Plan | null = cover && better(cover, greedy) ? cover : greedy;
  let expansions = 0;
  let exhausted = false;
  let stoppedBy: AllocationResult['stoppedBy'] = null;

  const remaining = new Map(lines.map((l) => [l.sku, l.qty]));
  const chosen: Candidate[] = [];
  const chosenIds = new Set<string>();

  const dfs = (km: number): void => {
    if (exhausted) return;
    if (++expansions > maxExpansions) { exhausted = true; stoppedBy = 'expansions'; return; }
    // every step: on a big cart one step costs ~0.5 ms, far more than reading the clock
    if (performance.now() - t0 > maxMs) { exhausted = true; stoppedBy = 'time'; return; }

    const open = lines.filter((l) => (remaining.get(l.sku) ?? 0) > 0);
    if (open.length === 0) {
      const p = planOf(chosen, lines);
      if (better(p, best)) best = p;
      return;
    }
    // bound: at least one more node is needed
    if (best) {
      const lb = chosen.length + 1;
      if (lb > best.shipments) return;
    }

    // branch on the open line with the fewest candidate nodes (most constrained)
    let pivotCands: Candidate[] = [];
    let fewest = Infinity;
    for (const l of open) {
      const all = bySku.get(l.sku)!;
      if (all.length - chosen.length >= fewest) continue; // cannot beat the current pivot
      const cs = all.filter((c) => !chosenIds.has(c.nodeId));
      if (cs.length < fewest) { fewest = cs.length; pivotCands = cs; }
    }
    if (pivotCands.length === 0) return;

    // try nodes that cover the most outstanding units first, then nearest
    const covers = (c: Candidate) =>
      open.reduce((s, l) => s + Math.min(remaining.get(l.sku)!, c.sellable[l.sku] ?? 0), 0);
    const ranked = pivotCands
      .map((c) => ({ c, cov: covers(c) }))
      .sort((a, b) => b.cov - a.cov || a.c.distKm - b.c.distKm || cmp(a.c.nodeId, b.c.nodeId));

    for (const { c } of ranked) {
      const nextKm = round(km + c.distKm);
      if (best && chosen.length + 1 === best.shipments && nextKm > best.totalKm) continue;
      if (best && chosen.length + 1 > best.shipments) break;
      // take
      const taken: [string, number][] = [];
      for (const l of open) {
        const t = Math.min(remaining.get(l.sku)!, c.sellable[l.sku] ?? 0);
        if (t > 0) { remaining.set(l.sku, remaining.get(l.sku)! - t); taken.push([l.sku, t]); }
      }
      chosen.push(c); chosenIds.add(c.nodeId);
      dfs(nextKm);
      chosen.pop(); chosenIds.delete(c.nodeId);
      for (const [sku, t] of taken) remaining.set(sku, remaining.get(sku)! + t);
      if (exhausted) return;
    }
  };

  dfs(0);
  return { feasible: true, plan: best, greedy, optimal: !exhausted, expansions, stoppedBy, elapsedMs: performance.now() - t0, shortSkus: [] };
}

export function distanceKm(a: { x: number; y: number }, b: { x: number; y: number }): number {
  return round(Math.hypot(a.x - b.x, a.y - b.y));
}
