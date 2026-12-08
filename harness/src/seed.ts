/**
 * Data generator: 5 warehouses + 200 store backrooms on a 1000x1000 km grid,
 * 50 scarce SKUs with ~1,200 units of total stock. Deterministic for a given SEED.
 *
 *   DATABASE_URL=... tsx src/seed.ts [--seed 42] [--units 1200] [--force]
 * Without --force it only seeds an empty database, so `docker compose up` never wipes data.
 */
import pg from 'pg';
import { rng, arg, flag } from './util.js';

export interface Network {
  nodes: { id: string; name: string; kind: 'warehouse' | 'store'; x: number; y: number }[];
  skus: { sku: string; name: string; price: number }[];
  stock: { sku: string; node: string; initial: number; safety: number }[];
}

const CITIES = [
  { name: 'Northgate', x: 180, y: 220 }, { name: 'Riverside', x: 520, y: 140 }, { name: 'Harbor', x: 860, y: 260 },
  { name: 'Midtown', x: 470, y: 480 }, { name: 'Westfield', x: 140, y: 640 }, { name: 'Lakeshore', x: 780, y: 620 },
  { name: 'Southpoint', x: 420, y: 860 }, { name: 'Eastvale', x: 900, y: 880 },
];
const WAREHOUSES = [
  { id: 'W1', name: 'DC North', x: 300, y: 180 }, { id: 'W2', name: 'DC East', x: 820, y: 420 },
  { id: 'W3', name: 'DC Central', x: 500, y: 560 }, { id: 'W4', name: 'DC West', x: 120, y: 820 },
  { id: 'W5', name: 'DC South', x: 700, y: 900 },
];
const STYLES = ['Linen Shirt', 'Denim Jacket', 'Wool Coat', 'Silk Scarf', 'Chino', 'Leather Boot', 'Knit Sweater',
  'Trench Coat', 'Sneaker', 'Polo', 'Midi Dress', 'Blazer', 'Cargo Pant', 'Parka', 'Loafer', 'Cardigan', 'Hoodie'];
const COLORS = ['Ivory', 'Navy', 'Olive', 'Sand', 'Black', 'Rust', 'Sage', 'Charcoal'];

export function generate(seed = 42, targetUnits = 1200): Network {
  const r = rng(seed);
  const nodes: Network['nodes'] = WAREHOUSES.map((w) => ({ ...w, kind: 'warehouse' as const }));
  for (let i = 1; i <= 200; i++) {
    const c = CITIES[Math.floor(r() * CITIES.length)];
    const g = () => (r() + r() + r() - 1.5) * 60; // ~gaussian, ±90 km
    nodes.push({ id: `S${i}`, name: `${c.name} #${i}`, kind: 'store',
      x: Math.round(Math.min(990, Math.max(10, c.x + g()))), y: Math.round(Math.min(990, Math.max(10, c.y + g()))) });
  }
  const skus: Network['skus'] = [];
  for (let i = 1; i <= 50; i++) {
    skus.push({ sku: `SKU-${String(i).padStart(3, '0')}`,
      name: `${COLORS[i % COLORS.length]} ${STYLES[i % STYLES.length]}`,
      price: 1999 + Math.floor(r() * 110) * 100 });
  }
  // raw stock, then scale to ~targetUnits
  const raw: Network['stock'] = [];
  const stores = nodes.filter((n) => n.kind === 'store');
  for (const s of skus) {
    for (const w of WAREHOUSES) if (r() < 0.55) raw.push({ sku: s.sku, node: w.id, initial: 1 + Math.floor(r() * 8), safety: 0 });
    const k = 6 + Math.floor(r() * 10);
    const picked = new Set<string>();
    while (picked.size < k) picked.add(stores[Math.floor(r() * stores.length)].id);
    for (const id of [...picked].sort()) {
      const initial = 1 + Math.floor(r() * 4);
      raw.push({ sku: s.sku, node: id, initial, safety: r() < 0.6 ? Math.min(initial, 1 + Math.floor(r() * 2)) : 0 });
    }
  }
  const total = raw.reduce((a, b) => a + b.initial, 0);
  const f = targetUnits / total;
  const stock = raw.map((x) => {
    const initial = Math.max(1, Math.round(x.initial * f));
    return { ...x, initial, safety: Math.min(x.safety, initial) };
  });
  return { nodes, skus, stock };
}

export async function load(url: string, net: Network) {
  const db = new pg.Client({ connectionString: url });
  await db.connect();
  try {
    await db.query('BEGIN');
    await db.query('TRUNCATE allocations, orders, reservation_lines, reservations, idempotency, stock, skus, nodes CASCADE');
    for (const n of net.nodes) await db.query('INSERT INTO nodes VALUES ($1,$2,$3,$4,$5)', [n.id, n.name, n.kind, n.x, n.y]);
    for (const s of net.skus) await db.query('INSERT INTO skus VALUES ($1,$2,$3)', [s.sku, s.name, s.price]);
    // full grid of (sku,node) rows keeps queries uniform; most rows are 0
    const have = new Map(net.stock.map((s) => [`${s.sku}|${s.node}`, s]));
    const values: unknown[] = []; const tuples: string[] = [];
    for (const s of net.skus) for (const n of net.nodes) {
      const st = have.get(`${s.sku}|${n.id}`);
      values.push(s.sku, n.id, st?.initial ?? 0, st?.safety ?? 0);
      const i = values.length;
      tuples.push(`($${i - 3},$${i - 2},$${i - 1},$${i})`);
      if (tuples.length === 2000) {
        await db.query(`INSERT INTO stock (sku,node_id,initial,safety) VALUES ${tuples.join(',')}`, values);
        tuples.length = 0; values.length = 0;
      }
    }
    if (tuples.length) await db.query(`INSERT INTO stock (sku,node_id,initial,safety) VALUES ${tuples.join(',')}`, values);
    await db.query('COMMIT');
  } catch (e) { await db.query('ROLLBACK'); throw e; } finally { await db.end(); }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const url = process.env.DATABASE_URL ?? 'postgres://app:app@localhost:55432/inventory';
  const net = generate(Number(arg('seed', '42')), Number(arg('units', '1200')));
  for (let i = 0; ; i++) {
    try {
      if (!flag('force')) {
        const probe = new pg.Client({ connectionString: url }); await probe.connect();
        const n = (await probe.query('SELECT count(*)::int n FROM nodes')).rows[0].n; await probe.end();
        if (n > 0) { console.log(`database already has ${n} nodes; not reseeding (use --force)`); process.exit(0); }
      }
      await load(url, net); break;
    } catch (e: any) {
      if (i > 60) throw e;
      console.log(`waiting for schema (${e.message})`); await new Promise((r) => setTimeout(r, 1000));
    }
  }
  const units = net.stock.reduce((a, b) => a + b.initial, 0);
  const sellable = net.stock.reduce((a, b) => a + b.initial - b.safety, 0);
  console.log(`seeded ${net.nodes.length} nodes, ${net.skus.length} SKUs, ${units} units (${sellable} sellable online, ${units - sellable} safety)`);
}
