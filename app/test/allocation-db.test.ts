/**
 * The allocator through the real path (loadCandidates -> allocate -> guarded
 * UPDATEs), checked against a brute-force oracle that reads the raw stock rows
 * itself. Then the same under concurrent inventory changes: every allocate()
 * call, re-plans included, is recorded and checked on its own inputs.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { setupDb, reset, fixture } from './helpers.js';
import type { Db } from '../src/db.js';
import { withTx } from '../src/db.js';
import type { Candidate, Line, AllocationResult } from '../src/allocation/allocator.js';

const calls: { lines: Line[]; cs: Candidate[]; res: AllocationResult }[] = [];
vi.mock('../src/allocation/allocator.js', async (orig) => {
  const m = await orig<typeof import('../src/allocation/allocator.js')>();
  return {
    ...m,
    allocate: (lines: Line[], cs: Candidate[], ...rest: [number?, number?]) => {
      const res = m.allocate(lines, cs, ...rest);
      calls.push({ lines, cs: structuredClone(cs), res });
      return res;
    },
  };
});
const { reserve } = await import('../src/inventory/reserve.js');

let a: Db, b: Db;
beforeAll(async () => { ({ a, b } = await setupDb()); });
afterAll(async () => { await a.end(); await b.end(); });
beforeEach(async () => { await reset(a); calls.length = 0; });

let seed = 99;
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const int = (lo: number, hi: number) => lo + Math.floor(rnd() * (hi - lo + 1));

/** Exact optimum (shipments, km) by enumerating node subsets by size. */
function bruteForce(lines: Line[], sell: (n: string, s: string) => number, dist: Map<string, number>) {
  const need = new Map<string, number>();
  for (const l of lines) need.set(l.sku, (need.get(l.sku) ?? 0) + l.qty);
  const nodes = [...dist.keys()].filter((n) => [...need.keys()].some((s) => sell(n, s) > 0));
  let best: { shipments: number; km: number } | null = null;
  const rec = (start: number, k: number, set: string[]) => {
    if (set.length === k) {
      if (![...need].every(([s, q]) => set.reduce((t, n) => t + sell(n, s), 0) >= q)) return;
      const km = set.reduce((t, n) => t + dist.get(n)!, 0);
      if (!best || km < best.km - 1e-6) best = { shipments: k, km };
      return;
    }
    for (let i = start; i < nodes.length; i++) rec(i + 1, k, [...set, nodes[i]]);
  };
  for (let k = 1; k <= nodes.length && !best; k++) rec(0, k, []);
  return best as { shipments: number; km: number } | null;
}

async function randomNetwork(nNodes: number, nSkus: number) {
  const nodes: [string, number][] = Array.from({ length: nNodes }, (_, i) => [`N${i}`, int(1, 60)]);
  const skus: [string, number][] = Array.from({ length: nSkus }, (_, i) => [`S${i}`, 100]);
  const stock: [string, string, number, number][] = [];
  for (const [n] of nodes) for (const [s] of skus) if (rnd() < 0.6) { const init = int(1, 6); stock.push([s, n, init, rnd() < 0.4 ? Math.min(init, int(1, 3)) : 0]); }
  await fixture(a, { nodes, skus, stock });
  // some units already held or sold, so on-shelf differs from initial
  await a.query(`UPDATE stock SET sold = LEAST(initial - safety, (random() * 2)::int) WHERE initial > safety AND random() < 0.4`);
  return { nodes, skus };
}

async function rawSellable(db: Db) {
  const { rows } = await db.query(`SELECT sku, node_id, initial - reserved - sold - safety AS s FROM stock`);
  const m = new Map(rows.map((r) => [`${r.node_id}|${r.sku}`, Number(r.s)]));
  return (n: string, s: string) => Math.max(0, m.get(`${n}|${s}`) ?? 0);
}

describe('allocation through the database, against a brute-force oracle', () => {
  it('120 random carts: each hold is the optimum of the raw stock rows (quantities, safety stock, splits)', async () => {
    let checked = 0, split = 0;
    for (let i = 0; i < 120; i++) {
      await reset(a);
      const { nodes, skus } = await randomNetwork(int(3, 8), int(2, 5));
      const lines = Array.from({ length: int(1, 4) }, () => ({ sku: skus[int(0, skus.length - 1)][0], qty: int(1, 4) }));
      const sell = await rawSellable(a);
      const dist = new Map(nodes.map(([n, x]) => [n, x]));
      const opt = bruteForce(lines, sell, dist);
      const out = await withTx(a, (tx) => reserve(tx, lines, { x: 0, y: 0 }));
      if (!opt) { expect(out.ok).toBe(false); continue; }
      expect(out.ok).toBe(true);
      if (!out.ok) continue;
      const { rows: held } = await a.query('SELECT sku, node_id, qty FROM reservation_lines WHERE reservation_id=$1', [out.reservationId]);
      const used = [...new Set(held.map((h) => h.node_id))];
      expect(used.length).toBe(opt.shipments);
      expect(used.reduce((t, n) => t + dist.get(n)!, 0)).toBeCloseTo(opt.km, 6);
      for (const h of held) expect(h.qty).toBeLessThanOrEqual(sell(h.node_id, h.sku));
      const want = new Map<string, number>();
      for (const l of lines) want.set(l.sku, (want.get(l.sku) ?? 0) + l.qty);
      for (const [s, q] of want) expect(held.filter((h) => h.sku === s).reduce((t, h) => t + h.qty, 0)).toBe(q);
      const { rows: [r] } = await a.query('SELECT plan FROM reservations WHERE id=$1', [out.reservationId]);
      expect(r.plan.chosen.map((c: any) => c.node).sort()).toEqual(used.sort());
      if (held.some((h) => held.some((o) => o.sku === h.sku && o.node_id !== h.node_id))) split++;
      checked++;
    }
    expect(checked).toBeGreaterThan(60);   // the fixture uses random(), so how many carts are feasible varies
    expect(split).toBeGreaterThan(0); // some lines really were split across nodes
  });

  it('under concurrent inventory changes every plan (re-plans included) is optimal for its snapshot, and no hold oversteps', async () => {
    const { nodes, skus } = await randomNetwork(8, 4);
    const dist = new Map(nodes.map(([n, x]) => [n, x]));
    const carts = Array.from({ length: 160 }, () =>
      Array.from({ length: int(1, 3) }, () => ({ sku: skus[int(0, skus.length - 1)][0], qty: int(1, 3) })));
    const outs = await Promise.all(carts.map((lines, i) =>
      withTx(i % 2 ? a : b, (tx) => reserve(tx, lines, { x: 0, y: 0 })).catch((e) => ({ ok: false, err: e }))));
    const holds = outs.filter((o: any) => o.ok) as any[];
    expect(outs.some((o: any) => !o.ok)).toBe(true);     // the stock really ran out
    // re-plans happened: more allocate() calls than carts
    expect(calls.length).toBeGreaterThan(carts.length);
    expect(holds.some((h) => h.attempts > 1)).toBe(true);
    for (const { lines, cs, res } of calls) {
      if (!res.feasible) continue;
      const sell = (n: string, s: string) => cs.find((c) => c.nodeId === n)?.sellable[s] ?? 0;
      const opt = bruteForce(lines, sell, dist)!;
      expect(res.plan!.shipments).toBe(opt.shipments);
      expect(res.plan!.totalKm).toBeCloseTo(opt.km, 6);
    }
    // the books: reserved = sum of held lines, nothing beyond safety stock
    const { rows } = await a.query(`
      SELECT s.sku, s.node_id, s.reserved, s.initial - s.sold - s.safety AS cap, coalesce(sum(l.qty), 0)::int AS held
        FROM stock s LEFT JOIN reservation_lines l ON l.sku = s.sku AND l.node_id = s.node_id
       GROUP BY s.sku, s.node_id, s.reserved, s.initial, s.sold, s.safety`);
    for (const r of rows) { expect(r.reserved).toBe(r.held); expect(r.reserved).toBeLessThanOrEqual(Math.max(0, r.cap)); }
    // each stored explanation names exactly the nodes its hold uses, and counts its re-plans
    for (const h of holds) {
      const { rows: [r] } = await a.query('SELECT plan FROM reservations WHERE id=$1', [h.reservationId]);
      const { rows: ls } = await a.query('SELECT DISTINCT node_id FROM reservation_lines WHERE reservation_id=$1', [h.reservationId]);
      expect(r.plan.chosen.map((c: any) => c.node).sort()).toEqual(ls.map((l) => l.node_id).sort());
      expect(r.plan.replans).toBe(h.attempts - 1);
    }
  });
});
