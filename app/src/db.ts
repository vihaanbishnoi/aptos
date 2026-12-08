import pg from 'pg';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export type Db = pg.Pool;
export type Tx = pg.PoolClient;

export function createPool(url: string, max = 20): Db {
  const pool = new pg.Pool({ connectionString: url, max });
  // bigint -> number: all money values stay well below 2^53 minor units.
  pg.types.setTypeParser(20, (v) => Number(v));
  pool.on('error', () => { /* idle client errors are retried by the pool */ });
  return pool;
}

const RETRYABLE = new Set(['40001', '40P01']); // serialization failure, deadlock

/** Run fn in a transaction; retries on deadlock/serialization errors. */
export async function withTx<T>(db: Db, fn: (tx: Tx) => Promise<T>, retries = 5): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (err: any) {
      await client.query('ROLLBACK').catch(() => {});
      if (RETRYABLE.has(err?.code) && attempt < retries) continue;
      throw err;
    } finally {
      client.release();
    }
  }
}

export async function migrate(db: Db): Promise<void> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [path.join(here, 'schema.sql'), path.join(here, '../../src/schema.sql')];
  let sql = '';
  for (const c of candidates) {
    try { sql = readFileSync(c, 'utf8'); break; } catch { /* try next */ }
  }
  if (!sql) throw new Error('schema.sql not found');
  await withTx(db, async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(424242)');
    await tx.query(sql);
  });
}
