import pg from 'pg';
import { createPool, migrate, type Db } from '../src/db.js';
import type { PaymentProvider, ChargeResult } from '../src/payment/client.js';

const ADMIN_URL = process.env.TEST_ADMIN_URL ?? 'postgres://app:app@localhost:55432/inventory';
export const TEST_URL = process.env.TEST_DATABASE_URL ?? 'postgres://app:app@localhost:55432/inventory_test';

export async function setupDb(): Promise<{ a: Db; b: Db }> {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  const exists = await admin.query(`SELECT 1 FROM pg_database WHERE datname='inventory_test'`);
  if (!exists.rowCount) await admin.query('CREATE DATABASE inventory_test');
  await admin.end();
  // two independent pools = two "replicas" contending through the database
  const a = createPool(TEST_URL, 20);
  const b = createPool(TEST_URL, 20);
  await migrate(a);
  return { a, b };
}

export async function reset(db: Db) {
  await db.query('TRUNCATE allocations, orders, reservation_lines, reservations, idempotency, stock, skus, nodes CASCADE');
}

/** nodes: [id, x_km]; all on the x axis, destination is x=0 so distance = x */
export async function fixture(db: Db, opts: {
  nodes: [string, number][];
  skus: [string, number][];                      // sku, price
  stock: [string, string, number, number?][];    // sku, node, initial, safety
}) {
  for (const [id, x] of opts.nodes) {
    await db.query(`INSERT INTO nodes VALUES ($1,$1,$2,$3,0)`, [id, id.startsWith('W') ? 'warehouse' : 'store', x]);
  }
  for (const [sku, price] of opts.skus) await db.query('INSERT INTO skus VALUES ($1,$1,$2)', [sku, price]);
  for (const [sku, node, initial, safety] of opts.stock) {
    await db.query('INSERT INTO stock (sku,node_id,initial,safety) VALUES ($1,$2,$3,$4)', [sku, node, initial, safety ?? 0]);
  }
}

export async function stockRow(db: Db, sku: string, node: string) {
  const { rows } = await db.query(
    `SELECT initial, reserved, sold, safety, initial - reserved - sold AS available FROM stock WHERE sku=$1 AND node_id=$2`, [sku, node]);
  return rows[0] as { initial: number; reserved: number; sold: number; safety: number; available: number };
}

/** Scriptable, idempotent fake provider that records every charge. */
export class FakePayment implements PaymentProvider {
  ledger = new Map<string, { status: 'charged' | 'declined' | 'cancelled'; amount: number }>();
  chargeCalls = 0;
  next: ChargeResult = 'charged';
  /** what the provider actually did when it reported 'unknown' */
  unknownLands = false;
  delayMs = 0;
  reconcileAnswer: 'auto' | 'unknown' = 'auto';

  /** 'unknown' charges still in flight at the provider: they land later (landLate) unless cancelled first */
  inFlight = new Map<string, number>();
  unknownLandsLate = false;

  async charge(key: string, amount: number): Promise<ChargeResult> {
    this.chargeCalls++;
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    const e = this.ledger.get(key);
    if (e) return e.status === 'charged' ? 'charged' : 'declined';
    if (this.inFlight.has(key)) return 'unknown'; // a repeat while the first is still in flight
    if (this.next === 'unknown') {
      if (this.unknownLandsLate) this.inFlight.set(key, amount);
      else if (this.unknownLands) this.ledger.set(key, { status: 'charged', amount });
      return 'unknown';
    }
    this.ledger.set(key, { status: this.next, amount });
    return this.next;
  }
  /** the delayed success: every in-flight charge that was not cancelled lands now */
  landLate() {
    for (const [key, amount] of this.inFlight) if (!this.ledger.has(key)) this.ledger.set(key, { status: 'charged', amount });
    this.inFlight.clear();
  }
  async reconcile(key: string) {
    if (this.reconcileAnswer === 'unknown') return 'unknown' as const;
    const e = this.ledger.get(key);
    if (e?.status === 'charged') return 'charged' as const;
    if (!e) this.ledger.set(key, { status: 'cancelled', amount: 0 }); // tombstone: a late landing is now blocked
    return 'not_charged' as const;
  }
  charged() { return [...this.ledger.values()].filter((e) => e.status === 'charged'); }
}
