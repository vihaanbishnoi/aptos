import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { allocate, greedyAllocate, type Candidate, type Line } from '../src/allocation/allocator.js';

const cand = (nodeId: string, distKm: number, sellable: Record<string, number>): Candidate => ({ nodeId, distKm, sellable });

describe('allocation: fewest shipments, then shortest distance', () => {
  it('worked example: ships everything from W2 although W1 and S7 are nearer', () => {
    const lines: Line[] = [{ sku: 'A', qty: 1 }, { sku: 'B', qty: 1 }, { sku: 'C', qty: 1 }];
    const cs = [cand('W1', 10, { A: 5, B: 5 }), cand('S7', 5, { C: 5 }), cand('W2', 40, { A: 5, B: 5, C: 5 })];
    const r = allocate(lines, cs);
    expect(r.plan!.nodes).toEqual(['W2']);
    expect(r.plan!.shipments).toBe(1);
    expect(r.greedy!.nodes).toEqual(['S7', 'W1']); // greedy "nearest per line" splits into 2
    expect(r.optimal).toBe(true);
  });

  it('breaks shipment ties by total distance', () => {
    const lines: Line[] = [{ sku: 'A', qty: 1 }, { sku: 'B', qty: 1 }];
    const cs = [cand('X', 50, { A: 1, B: 1 }), cand('Y', 30, { A: 1, B: 1 }), cand('Z', 1, { A: 1 })];
    expect(allocate(lines, cs).plan!.nodes).toEqual(['Y']);
  });

  it('splits a line across nodes only when no single node has enough', () => {
    const r = allocate([{ sku: 'A', qty: 5 }], [cand('N1', 1, { A: 3 }), cand('N2', 2, { A: 3 }), cand('N3', 100, { A: 5 })]);
    expect(r.plan!.nodes).toEqual(['N3']);
    const r2 = allocate([{ sku: 'A', qty: 5 }], [cand('N1', 1, { A: 3 }), cand('N2', 2, { A: 3 })]);
    expect(r2.plan!.shipments).toBe(2);
    expect(r2.plan!.assignments.reduce((s, a) => s + a.qty, 0)).toBe(5);
  });

  it('reports infeasible SKUs instead of guessing', () => {
    const r = allocate([{ sku: 'A', qty: 3 }, { sku: 'B', qty: 1 }], [cand('N1', 1, { A: 2, B: 1 })]);
    expect(r.feasible).toBe(false);
    expect(r.shortSkus).toEqual(['A']);
  });

  it('with an exhausted search budget still returns a valid plan (never worse than greedy)', () => {
    const lines: Line[] = [{ sku: 'A', qty: 1 }, { sku: 'B', qty: 1 }, { sku: 'C', qty: 1 }];
    const cs = [cand('W1', 10, { A: 5, B: 5 }), cand('S7', 5, { C: 5 }), cand('W2', 40, { A: 5, B: 5, C: 5 })];
    const r = allocate(lines, cs, 1);
    expect(r.optimal).toBe(false);
    expect(r.plan!.shipments).toBeLessThanOrEqual(r.greedy!.shipments);
  });

  it('a 50-line cart over 1,020 nodes stops at the time budget with a valid plan', () => {
    let seed = 7; const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const cs = Array.from({ length: 1020 }, (_, i) => cand(`N${i}`, Math.round(rnd() * 1000), {}));
    const lines: Line[] = Array.from({ length: 50 }, (_, i) => ({ sku: `S${i}`, qty: 1 }));
    for (const l of lines) for (let k = 0; k < 40; k++) cs[Math.floor(rnd() * cs.length)].sellable[l.sku] = 1 + Math.floor(rnd() * 3);
    allocate(lines, cs, 1_000_000, 25);   // warm-up: the engine runs this thousands of times; a cold JIT is a test artefact
    const r = allocate(lines, cs, 1_000_000, 25);
    expect(r.stoppedBy).toBe('time');
    expect(r.elapsedMs).toBeLessThan(25 + 10); // the clock is read every step, so at most one step over
    const p = r.plan!;
    for (const l of lines) expect(p.assignments.filter((a) => a.sku === l.sku).reduce((s, a) => s + a.qty, 0)).toBe(l.qty);
    expect(p.shipments).toBeLessThan(r.greedy!.shipments);
  });

  it('is deterministic: same input, same plan, 500 times', () => {
    const lines: Line[] = [{ sku: 'A', qty: 2 }, { sku: 'B', qty: 1 }];
    const cs = [cand('P', 10, { A: 1, B: 1 }), cand('Q', 10, { A: 1, B: 1 }), cand('R', 10, { A: 2 })];
    const first = JSON.stringify(allocate(lines, cs).plan);
    for (let i = 0; i < 500; i++) expect(JSON.stringify(allocate(lines, [...cs].reverse()).plan)).toBe(first);
  });
});

/** Exhaustive oracle: try every subset of nodes (small instances only). */
function bruteForce(lines: Line[], cs: Candidate[]) {
  let best: { n: number; km: number } | null = null;
  for (let mask = 1; mask < 1 << cs.length; mask++) {
    const chosen = cs.filter((_, i) => mask & (1 << i));
    const ok = lines.every((l) => chosen.reduce((s, c) => s + (c.sellable[l.sku] ?? 0), 0) >= l.qty);
    if (!ok) continue;
    const km = Math.round(chosen.reduce((s, c) => s + c.distKm, 0) * 1000) / 1000;
    if (!best || chosen.length < best.n || (chosen.length === best.n && km < best.km)) best = { n: chosen.length, km };
  }
  return best;
}

const instance = fc.record({
  lines: fc.uniqueArray(fc.record({ sku: fc.constantFrom('A', 'B', 'C', 'D'), qty: fc.integer({ min: 1, max: 3 }) }),
    { minLength: 1, maxLength: 4, selector: (l) => l.sku }),
  nodes: fc.array(fc.record({
    distKm: fc.integer({ min: 1, max: 500 }),
    stock: fc.record({ A: fc.nat(3), B: fc.nat(3), C: fc.nat(3), D: fc.nat(3) }),
  }), { minLength: 1, maxLength: 9 }),
});

describe('allocation properties (vs exhaustive oracle)', () => {
  it('is optimal, exact, within stock, and never worse than greedy', () => {
    fc.assert(fc.property(instance, ({ lines, nodes }) => {
      const cs = nodes.map((n, i) => cand(`N${i}`, n.distKm,
        Object.fromEntries(Object.entries(n.stock).filter(([, v]) => v > 0))));
      const r = allocate(lines, cs, 20000, Infinity); // no time budget: the oracle checks optimality
      const oracle = bruteForce(lines, cs);
      if (!oracle) { expect(r.feasible).toBe(false); return; }
      expect(r.feasible).toBe(true);
      const p = r.plan!;
      expect(p.shipments).toBe(oracle.n);
      expect(p.totalKm).toBeCloseTo(oracle.km, 6);
      for (const l of lines) {
        expect(p.assignments.filter((a) => a.sku === l.sku).reduce((s, a) => s + a.qty, 0)).toBe(l.qty);
      }
      for (const a of p.assignments) {
        expect(a.qty).toBeLessThanOrEqual(cs.find((c) => c.nodeId === a.nodeId)!.sellable[a.sku]);
      }
      const g = greedyAllocate(lines, cs);
      if (g) expect(p.shipments).toBeLessThanOrEqual(g.shipments);
    }), { numRuns: 2000 });
  });
});
