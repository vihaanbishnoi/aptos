/**
 * Retailer-scale seed: many stores, a large catalogue, stock only where it
 * actually is (sparse, like a real stock ledger). Generated inside Postgres,
 * so a million stock rows load in seconds.
 *
 *   tsx src/scale.ts [--stores 1000] [--warehouses 20] [--skus 20000] [--per-sku 40]
 *
 * Then run the normal load against it (src/load.ts) and compare with the
 * flash-sale seed. Prints the query plan of the hot read, to show that the work
 * per cart depends on how many nodes stock that SKU, not on catalogue size.
 * Reseed the normal data afterwards with: tsx src/seed.ts --force
 */
import pg from 'pg';
import { arg } from './util.js';

const DB = process.env.DATABASE_URL ?? 'postgres://app:app@localhost:55432/inventory';
const STORES = Number(arg('stores', '1000'));
const WAREHOUSES = Number(arg('warehouses', '20'));
const SKUS = Number(arg('skus', '20000'));
const PER_SKU = Number(arg('per-sku', '40')); // stores stocking each SKU, on average

async function main() {
  const db = new pg.Client({ connectionString: DB });
  await db.connect();
  const t0 = performance.now();
  await db.query('BEGIN');
  await db.query('TRUNCATE allocations, orders, reservation_lines, reservations, idempotency, stock, skus, nodes CASCADE');
  await db.query('SELECT setseed(0.42)');
  await db.query(`INSERT INTO nodes SELECT 'W'||g, 'DC '||g, 'warehouse', (random()*1000)::int, (random()*1000)::int
                    FROM generate_series(1, $1) g`, [WAREHOUSES]);
  await db.query(`INSERT INTO nodes SELECT 'S'||g, 'Store '||g, 'store', (random()*1000)::int, (random()*1000)::int
                    FROM generate_series(1, $1) g`, [STORES]);
  await db.query(`INSERT INTO skus SELECT 'SKU-'||lpad(g::text, 5, '0'), 'Item '||g, 1999 + (random()*110)::int * 100
                    FROM generate_series(1, $1) g`, [SKUS]);
  // each SKU in about half the warehouses, and in PER_SKU random stores with a little safety stock
  await db.query(`INSERT INTO stock (sku, node_id, initial, safety)
                  SELECT s.sku, n.id, 5 + (random()*35)::int, 0
                    FROM skus s CROSS JOIN nodes n WHERE n.kind = 'warehouse' AND random() < 0.5`);
  await db.query(`INSERT INTO stock (sku, node_id, initial, safety)
                  SELECT sku, id, i, least(i, (random()*2)::int)
                    FROM (SELECT s.sku, n.id, 1 + (random()*5)::int AS i
                            FROM skus s CROSS JOIN nodes n
                           WHERE n.kind = 'store' AND random() < $1) x`, [PER_SKU / STORES]);
  await db.query('COMMIT');
  await db.query('ANALYZE');
  const secs = (performance.now() - t0) / 1000;

  const { rows: [c] } = await db.query(`SELECT (SELECT count(*) FROM nodes)::int nodes, (SELECT count(*) FROM skus)::int skus,
      count(*)::int rows, sum(initial)::bigint units FROM stock`);
  console.log(`seeded ${c.nodes} nodes, ${c.skus} SKUs, ${c.rows.toLocaleString('en-US')} stock rows, ` +
    `${Number(c.units).toLocaleString('en-US')} units in ${secs.toFixed(1)} s`);

  // the read every reservation does: candidates for the cart's SKUs
  const plan = await db.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
      SELECT s.node_id, n.x_km, n.y_km, s.sku, (s.initial - s.reserved - s.sold - s.safety) AS sellable
        FROM stock s JOIN nodes n ON n.id = s.node_id
       WHERE s.sku = ANY($1) AND s.initial - s.reserved - s.sold - s.safety > 0`,
    [['SKU-00007', 'SKU-01234', 'SKU-19999']]);
  console.log('\nplan of the candidate read for a 3-SKU cart:');
  for (const r of plan.rows) console.log('  ' + r['QUERY PLAN']);
  await db.end();
}

main().catch((e) => { console.error(e); process.exit(1); });
