import { randomUUID } from 'node:crypto';
import type { Tx } from '../db.js';
import { allocate, distanceKm, type Candidate, type Line, type AllocationResult } from '../allocation/allocator.js';
import { config } from '../config.js';

export interface Destination { x: number; y: number }

export type Placed = { ok: true; reservationId: string; expiresAt: string; amountMinor: number; result: AllocationResult; attempts: number };
export type ReserveOutcome = Placed | { ok: false; code: 'OUT_OF_STOCK' | 'UNKNOWN_SKU'; detail: unknown };

/**
 * Read current stock on the shelf for the cart's SKUs (a snapshot: may be stale,
 * never trusted for correctness). Only units above safety stock are offered to the
 * allocator; the units safety stock holds back are kept for the explanation.
 */
export async function loadCandidates(tx: Tx, skus: string[], dest: Destination, lock = false): Promise<Candidate[]> {
  // lock: read the rows FOR UPDATE, in the same (sku, node) order every writer locks in, so
  // the plan is made on current numbers that nobody can change before this transaction ends
  const { rows } = await tx.query(
    `SELECT s.node_id, n.x_km, n.y_km, s.sku, s.initial - s.reserved - s.sold AS on_shelf, s.safety
       FROM stock s JOIN nodes n ON n.id = s.node_id
      WHERE s.sku = ANY($1) AND s.initial - s.reserved - s.sold > 0
      ${lock ? 'ORDER BY s.sku, s.node_id FOR UPDATE OF s' : ''}`,
    [skus],
  );
  const byNode = new Map<string, Candidate>();
  for (const r of rows) {
    let c = byNode.get(r.node_id);
    if (!c) {
      c = { nodeId: r.node_id, distKm: distanceKm({ x: r.x_km, y: r.y_km }, dest), sellable: {}, safetyHeld: {} };
      byNode.set(r.node_id, c);
    }
    const onShelf = Number(r.on_shelf), safety = Number(r.safety);
    if (onShelf > safety) c.sellable[r.sku] = onShelf - safety;
    if (safety > 0) c.safetyHeld![r.sku] = Math.min(safety, onShelf);
  }
  return [...byNode.values()];
}

/**
 * Place a hold inside the caller's transaction.
 * The plan comes from a snapshot; each unit is then taken with a guarded
 * single-row UPDATE. If any row lost a race, roll back to the savepoint and
 * re-plan with fresh numbers; the last attempt plans on locked rows, so it
 * cannot lose. The CHECK constraint is the last line of defence.
 *
 * The guarded UPDATEs run last. A stock row stays locked from its UPDATE to
 * COMMIT, and on a hot SKU every other shopper waits for that lock, so the
 * hold's own rows, and whatever the caller must write with it (`onPlaced`:
 * the stored response, the order row), are written first. On a lost race the
 * savepoint rollback undoes them too.
 */
export async function reserve(
  tx: Tx, rawLines: Line[], dest: Destination, status: 'HELD' | 'CHECKOUT' = 'HELD',
  onPlaced?: (placed: Placed) => Promise<void>,
): Promise<ReserveOutcome> {
  const lines = rawLines.map((l) => ({ sku: String(l.sku), qty: Math.trunc(l.qty) }));
  const skus = [...new Set(lines.map((l) => l.sku))].sort();
  const { rows: priceRows } = await tx.query('SELECT sku, price_minor FROM skus WHERE sku = ANY($1)', [skus]);
  if (priceRows.length !== skus.length) {
    const known = new Set(priceRows.map((r) => r.sku));
    return { ok: false, code: 'UNKNOWN_SKU', detail: { skus: skus.filter((s) => !known.has(s)) } };
  }
  const price = new Map(priceRows.map((r) => [r.sku, Number(r.price_minor)]));
  const amountMinor = lines.reduce((s, l) => s + l.qty * price.get(l.sku)!, 0);

  let last: AllocationResult | null = null;
  for (let attempt = 1; attempt <= config.reserveMaxAttempts; attempt++) {
    // Optimistic first (no locks while planning). If every optimistic try lost a race, the
    // last one locks the rows first: it cannot lose, so a 409 means the stock is really gone,
    // never "somebody was faster three times".
    const candidates = await loadCandidates(tx, skus, dest, attempt === config.reserveMaxAttempts);
    const result = allocate(lines, candidates, config.allocMaxExpansions, config.allocMaxMs);
    last = result;
    if (!result.feasible || !result.plan) {
      return { ok: false, code: 'OUT_OF_STOCK', detail: { short_skus: result.shortSkus } };
    }

    // lock rows in a global order (sku, node) to avoid deadlocks
    const assignments = [...result.plan.assignments].sort((a, b) =>
      a.sku === b.sku ? (a.nodeId < b.nodeId ? -1 : 1) : a.sku < b.sku ? -1 : 1);

    await tx.query('SAVEPOINT reserve_attempt');
    const id = randomUUID();
    const { rows } = await tx.query(
      `INSERT INTO reservations (id, status, dest_x, dest_y, amount_minor, plan, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6, now() + make_interval(secs => $7)) RETURNING expires_at`,
      [id, status, dest.x, dest.y, amountMinor, explainDoc(result, candidates, attempt), config.holdTtlSeconds],
    );
    await tx.query(
      `INSERT INTO reservation_lines (reservation_id, sku, node_id, qty)
       SELECT $1, * FROM unnest($2::text[], $3::text[], $4::int[])`,
      [id, assignments.map((a) => a.sku), assignments.map((a) => a.nodeId), assignments.map((a) => a.qty)]);
    const placed: Placed = { ok: true, reservationId: id, expiresAt: rows[0].expires_at.toISOString(), amountMinor, result, attempts: attempt };
    if (onPlaced) await onPlaced(placed);

    // last: take the units, rows locked in (sku, node) order
    let lost = false;
    for (const a of assignments) {
      const r = await tx.query(
        `UPDATE stock SET reserved = reserved + $3
          WHERE sku = $1 AND node_id = $2 AND initial - reserved - sold - safety >= $3`,
        [a.sku, a.nodeId, a.qty],
      );
      if (r.rowCount !== 1) { lost = true; break; }
    }
    if (lost) { await tx.query('ROLLBACK TO SAVEPOINT reserve_attempt'); continue; }
    return placed;   // the savepoint is left for COMMIT to drop: one round trip less inside the lock
  }
  return { ok: false, code: 'OUT_OF_STOCK', detail: { reason: 'contention', short_skus: last?.shortSkus ?? [] } };
}

/** Return held units to available. Caller must hold the reservation row lock. */
export async function releaseLines(tx: Tx, reservationId: string): Promise<void> {
  const { rows } = await tx.query(
    'SELECT sku, node_id, qty FROM reservation_lines WHERE reservation_id = $1 ORDER BY sku, node_id', [reservationId]);
  for (const r of rows) {
    await tx.query('UPDATE stock SET reserved = reserved - $3 WHERE sku = $1 AND node_id = $2',
      [r.sku, r.node_id, r.qty]);
  }
}

/** The "why this node" document stored with each hold. */
export function explainDoc(result: AllocationResult, candidates: Candidate[], attempt: number) {
  const plan = result.plan!;
  const greedy = result.greedy;
  const used = new Set(plan.nodes);
  const lines = new Map<string, number>();
  for (const a of plan.assignments) lines.set(a.sku, (lines.get(a.sku) ?? 0) + a.qty);
  // a node that would have covered a line if it could use its safety stock
  const blockedBySafety = (c: Candidate) => [...lines].filter(([sku, q]) =>
    (c.sellable[sku] ?? 0) < q && (c.sellable[sku] ?? 0) + (c.safetyHeld?.[sku] ?? 0) >= q).map(([sku]) => sku);
  // Each reason is a checked fact, not a guess (harness/src/alloc-oracle.ts verifies every one):
  //  greedy_pick_would_split_shipment  greedy took this node and greedy ships more parcels
  //  greedy_pick_costs_more_km         greedy took it, same parcels, more km
  //  safety_stock_reserved_for_stores  it could fill a line only by using safety stock
  //  no_sellable_stock_for_cart        nothing on it is sellable for this cart
  //  not_needed_for_min_shipments      the plan is proven optimal without it
  //  not_used_by_best_plan_found       the search was cut short, so only "not in the best plan found"
  const greedyWorse = greedy && greedy.shipments > plan.shipments ? 'greedy_pick_would_split_shipment'
    : greedy && greedy.shipments === plan.shipments && greedy.totalKm > plan.totalKm ? 'greedy_pick_costs_more_km' : null;
  const nearestRejected = [...candidates]
    .filter((c) => !used.has(c.nodeId))
    .sort((a, b) => a.distKm - b.distKm || (a.nodeId < b.nodeId ? -1 : 1))
    .slice(0, 5)
    .map((c) => {
      const safety = blockedBySafety(c).sort();
      const useful = [...lines.keys()].some((sku) => (c.sellable[sku] ?? 0) > 0);
      const reason = greedyWorse && greedy!.nodes.includes(c.nodeId) ? greedyWorse
        : safety.length ? 'safety_stock_reserved_for_stores'
        : !useful ? 'no_sellable_stock_for_cart'
        : result.optimal ? 'not_needed_for_min_shipments' : 'not_used_by_best_plan_found';
      return {
        node: c.nodeId, km: c.distKm, sellable: c.sellable, safety_held: c.safetyHeld, reason,
        ...(safety.length ? { safety_blocked_skus: safety } : {}),
      };
    });
  return {
    chosen: plan.nodes.map((n) => {
      const c = candidates.find((x) => x.nodeId === n)!;
      const lines = plan.assignments.filter((a) => a.nodeId === n);
      // one line: say "nearest" only if no unused, nearer node could have shipped those units
      const nearer = lines.length === 1 && candidates.some((o) => !used.has(o.nodeId) && o.distKm < c.distKm
        && (o.sellable[lines[0].sku] ?? 0) >= lines[0].qty);
      const reason = lines.length > 1 ? 'covers_multiple_lines'   // one assignment per SKU per node
        : nearer ? 'best_found_within_search_budget' : 'only_or_nearest_cover';
      return { node: n, km: c.distKm, lines, reason };
    }),
    shipments: plan.shipments,
    total_km: plan.totalKm,
    greedy: greedy ? { nodes: greedy.nodes, shipments: greedy.shipments, total_km: greedy.totalKm } : null,
    beat_greedy: greedy ? greedy.shipments > plan.shipments || (greedy.shipments === plan.shipments && greedy.totalKm > plan.totalKm) : false,
    optimal: result.optimal,
    search_expansions: result.expansions,
    search_stopped_by: result.stoppedBy,
    search_ms: Math.round(result.elapsedMs * 100) / 100,
    candidates_considered: candidates.filter((c) => Object.keys(c.sellable).length > 0).length,
    replans: attempt - 1,
    nearest_rejected: nearestRejected,
  };
}
