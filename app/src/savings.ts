import type { Db } from './db.js';

export interface Savings {
  /** confirmed orders */
  orders: number;
  /** confirmed orders where greedy could also fill the cart, so the two can be compared */
  compared: number;
  /** confirmed orders that greedy could not have filled at all */
  greedy_could_not_fill: number;
  /** compared orders where our plan used fewer parcels, or the same parcels and fewer km */
  beat_greedy: number;
  /** parcels shipped for the compared orders, by our plan and by greedy */
  parcels: number;
  greedy_parcels: number;
  parcels_saved: number;
  /** total distance from shipping nodes to customers; can be negative, because we minimise parcels first */
  km_saved: number;
  parcel_cost_minor: number;
  /** parcels_saved x parcel_cost_minor: an estimate, the cost per parcel is an assumption */
  cost_saved_minor: number;
}

/**
 * What the allocator saved against "nearest node for each line" (greedy), over
 * confirmed orders. Both plans are stored on the reservation at hold time
 * (reservations.plan), so this is a read over facts, not a re-simulation.
 */
export async function shippingSavings(db: Pick<Db, 'query'>, parcelCostMinor: number): Promise<Savings> {
  const { rows } = await db.query(`
    WITH c AS (
      SELECT (r.plan->>'shipments')::int           AS parcels,
             (r.plan->>'total_km')::float          AS km,
             jsonb_typeof(r.plan->'greedy') = 'object' AS comparable,
             (r.plan->'greedy'->>'shipments')::int AS g_parcels,
             (r.plan->'greedy'->>'total_km')::float AS g_km,
             coalesce((r.plan->>'beat_greedy')::boolean, false) AS beat
        FROM orders o JOIN reservations r ON r.id = o.reservation_id
       WHERE o.state = 'CONFIRMED')
    SELECT count(*)::int                                            AS orders,
           count(*) FILTER (WHERE comparable)::int                  AS compared,
           count(*) FILTER (WHERE NOT comparable)::int              AS greedy_could_not_fill,
           count(*) FILTER (WHERE comparable AND beat)::int         AS beat_greedy,
           coalesce(sum(parcels) FILTER (WHERE comparable), 0)::int AS parcels,
           coalesce(sum(g_parcels) FILTER (WHERE comparable), 0)::int AS greedy_parcels,
           coalesce(sum(g_km - km) FILTER (WHERE comparable), 0)::float AS km_saved
      FROM c`);
  const r = rows[0];
  const parcelsSaved = r.greedy_parcels - r.parcels;
  return {
    orders: r.orders,
    compared: r.compared,
    greedy_could_not_fill: r.greedy_could_not_fill,
    beat_greedy: r.beat_greedy,
    parcels: r.parcels,
    greedy_parcels: r.greedy_parcels,
    parcels_saved: parcelsSaved,
    km_saved: Math.round(r.km_saved),
    parcel_cost_minor: parcelCostMinor,
    cost_saved_minor: parcelsSaved * parcelCostMinor,
  };
}
