import { createHash } from 'node:crypto';
import type { Db, Tx } from './db.js';
import { config } from './config.js';

export interface StoredResponse { statusCode: number; body: unknown }

/** JSON with object keys sorted at every level: a client that re-serialises its retry in another key order is the same request. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson((v as any)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

export const hashRequest = (body: unknown) =>
  createHash('sha256').update(canonicalJson(body)).digest('hex');

export type Claim =
  | { kind: 'claimed' }
  | { kind: 'replay'; response: StoredResponse }
  | { kind: 'in_progress' }
  | { kind: 'mismatch' };

/**
 * Claim a key inside the caller's transaction.
 * INSERT ... ON CONFLICT DO NOTHING blocks while another transaction holds an
 * uncommitted insert of the same key, so a concurrent duplicate waits for the
 * first one to commit (or roll back) instead of doing the work twice.
 */
export async function claim(tx: Tx, route: string, key: string, requestHash: string): Promise<Claim> {
  const ins = await tx.query(
    `INSERT INTO idempotency (key, route, request_hash, state) VALUES ($1,$2,$3,'IN_PROGRESS')
     ON CONFLICT DO NOTHING`, [key, route, requestHash]);
  if (ins.rowCount === 1) return { kind: 'claimed' };
  const { rows } = await tx.query('SELECT * FROM idempotency WHERE route=$1 AND key=$2', [route, key]);
  const row = rows[0];
  if (row.request_hash !== requestHash) return { kind: 'mismatch' };
  if (row.state === 'DONE') return { kind: 'replay', response: { statusCode: row.status_code, body: JSON.parse(row.body) } };
  return { kind: 'in_progress' };
}

/** Store the response once. Later calls (e.g. recovery reaching a terminal state) do not overwrite it. */
export async function complete(tx: Tx | Db, route: string, key: string, res: StoredResponse): Promise<void> {
  await tx.query(
    `UPDATE idempotency SET state='DONE', status_code=$3, body=$4
      WHERE route=$1 AND key=$2 AND state='IN_PROGRESS'`,
    [route, key, res.statusCode, JSON.stringify(res.body)]);
}

/** Wait for an in-flight first call (possibly on another replica) to finish. */
export async function waitForResponse(db: Db, route: string, key: string): Promise<StoredResponse | null> {
  const deadline = Date.now() + config.idemWaitMs;
  let delay = 20;
  while (Date.now() < deadline) {
    const { rows } = await db.query(
      `SELECT state, status_code, body FROM idempotency WHERE route=$1 AND key=$2`, [route, key]);
    if (rows[0]?.state === 'DONE') return { statusCode: rows[0].status_code, body: JSON.parse(rows[0].body) };
    await new Promise((r) => setTimeout(r, delay));
    delay = Math.min(delay * 2, 250);
  }
  return null;
}
