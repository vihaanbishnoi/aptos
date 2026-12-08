import { randomUUID } from 'node:crypto';
import type { Db, Tx } from '../db.js';
import { withTx } from '../db.js';
import { config } from '../config.js';
import { claim, complete, waitForResponse, hashRequest, type StoredResponse } from '../idempotency.js';
import { reserve, releaseLines, type Destination } from '../inventory/reserve.js';
import type { PaymentProvider } from '../payment/client.js';
import type { Line } from '../allocation/allocator.js';
import { crashPoint } from '../faults.js';

export const ROUTE = 'checkout';

/** Saga states. Persisted BEFORE the side effect they guard. */
export const OPEN_STATES = ['RESERVATION_CONFIRMED', 'PAYMENT_PENDING', 'PAYMENT_UNKNOWN', 'PAID'] as const;
export const TERMINAL_STATES = ['CONFIRMED', 'PAYMENT_DECLINED', 'PAYMENT_FAILED'] as const;
export type OrderState = (typeof OPEN_STATES)[number] | (typeof TERMINAL_STATES)[number];

/**
 * Who is driving an order. The token is new for every claim, so writes are fenced
 * per claim: a stalled driver is locked out even when the replica that took over
 * has the same name (for example its own recovery loop, or itself after a restart).
 * The owner name is only for history and the dashboard.
 */
export interface Lease { owner: string; token: string }

export interface CheckoutBody {
  reservation_id?: string;
  lines?: Line[];
  destination?: Destination;
}

const err = (statusCode: number, error: string, extra: object = {}): StoredResponse =>
  ({ statusCode, body: { error, ...extra } });

/**
 * POST /checkout. Step 1 (one transaction): claim the idempotency key,
 * confirm the hold (HELD -> CHECKOUT, which stops it expiring) or reserve inline,
 * and create the order row with a lease owned by this replica.
 * Then drive the saga in-process. If this replica dies, recovery finishes it.
 */
export async function checkout(db: Db, pay: PaymentProvider, key: string, body: CheckoutBody): Promise<StoredResponse> {
  const reqHash = hashRequest(body);
  const first = await withTx(db, async (tx) => {
    const c = await claim(tx, ROUTE, key, reqHash);
    if (c.kind === 'replay') return { done: c.response };
    if (c.kind === 'mismatch') return { done: err(422, 'IDEMPOTENCY_KEY_REUSED') };
    if (c.kind === 'in_progress') return { wait: true as const };

    const fail = async (r: StoredResponse) => { await complete(tx, ROUTE, key, r); return { done: r }; };

    const orderId = randomUUID();
    const lease: Lease = { owner: config.replicaId, token: randomUUID() };
    const createOrder = (reservationId: string, amount: number) => tx.query(
      `INSERT INTO orders (id, reservation_id, idem_key, state, amount_minor, lease_owner, lease_token, lease_until, history)
       VALUES ($1,$2,$3,'RESERVATION_CONFIRMED',$4,$5,$6, now() + make_interval(secs => $7), $8)`,
      [orderId, reservationId, key, amount, lease.owner, lease.token, config.leaseSeconds,
        JSON.stringify([{ state: 'RESERVATION_CONFIRMED', at: new Date().toISOString(), by: lease.owner }])]);

    if (body.reservation_id) {
      const { rows } = await tx.query(
        `SELECT id, status, amount_minor, expires_at > now() AS live FROM reservations WHERE id = $1 FOR UPDATE`,
        [body.reservation_id]);
      const r = rows[0];
      if (!r) return fail(err(404, 'RESERVATION_NOT_FOUND'));
      // expired is 410 whether or not the sweeper has run yet; any other non-HELD status is 409
      if (r.status === 'EXPIRED' || (r.status === 'HELD' && !r.live)) return fail(err(410, 'RESERVATION_EXPIRED'));
      if (r.status !== 'HELD') return fail(err(409, 'RESERVATION_NOT_HELD', { reservation_status: r.status }));
      await tx.query(`UPDATE reservations SET status='CHECKOUT' WHERE id=$1`, [r.id]);
      await createOrder(r.id, Number(r.amount_minor));
    } else {
      // inline: the order row is written before the stock is taken (see reserve), and rolls back with a lost race
      const res = await reserve(tx, body.lines!, body.destination ?? { x: 0, y: 0 }, 'CHECKOUT',
        async (p) => { await createOrder(p.reservationId, p.amountMinor); });
      if (!res.ok) return fail(err(res.code === 'OUT_OF_STOCK' ? 409 : 422, res.code, { detail: res.detail }));
    }
    return { orderId, lease };
  });

  if ('done' in first) return first.done!;
  crashPoint('order_created');
  if ('orderId' in first) await drive(db, pay, first.orderId!, first.lease!);
  const res = await waitForResponse(db, ROUTE, key);
  return res ?? err(503, 'REQUEST_IN_PROGRESS', { retry_after_s: 1 });
}

/** Compare-and-set a state transition, fenced by the lease token of this claim. */
async function transition(tx: Tx | Db, id: string, from: OrderState, to: OrderState, lease: Lease, note?: string): Promise<boolean> {
  const r = await tx.query(
    `UPDATE orders SET state=$3, updated_at=now(), lease_until = now() + make_interval(secs => $5),
            history = history || jsonb_build_array(jsonb_build_object('state',$3::text,'at',now(),'by',$4::text,'note',$6::text))
      WHERE id=$1 AND state=$2 AND lease_token=$7`,
    [id, from, to, lease.owner, config.leaseSeconds, note ?? null, lease.token]);
  return r.rowCount === 1;
}

export async function orderView(q: Tx | Db, orderId: string) {
  const { rows } = await q.query(
    `SELECT o.id, o.state, o.amount_minor, o.reservation_id, o.created_at, o.updated_at, o.history, r.plan
       FROM orders o JOIN reservations r ON r.id = o.reservation_id WHERE o.id=$1`, [orderId]);
  if (!rows[0]) return null;
  const o = rows[0];
  const { rows: alloc } = await q.query(
    `SELECT sku, node_id, qty FROM allocations WHERE order_id=$1 ORDER BY sku, node_id`, [orderId]);
  return {
    order_id: o.id, status: o.state, amount_minor: Number(o.amount_minor), reservation_id: o.reservation_id,
    allocations: alloc, shipments: new Set(alloc.map((a: any) => a.node_id)).size,
    created_at: o.created_at, updated_at: o.updated_at, history: o.history,
  };
}

async function respond(tx: Tx, orderId: string, statusCode: number) {
  const { rows } = await tx.query('SELECT idem_key FROM orders WHERE id=$1', [orderId]);
  const view = await orderView(tx, orderId);
  const { history, created_at, updated_at, ...body } = view!;
  void history; void created_at; void updated_at;
  await complete(tx, ROUTE, rows[0].idem_key, { statusCode, body });
}

/** Undo the hold: stock back to available, reservation RELEASED, order -> terminal failure. */
async function failAndRelease(db: Db, id: string, from: OrderState, to: 'PAYMENT_DECLINED' | 'PAYMENT_FAILED', lease: Lease, note: string) {
  await withTx(db, async (tx) => {
    if (!(await transition(tx, id, from, to, lease, note))) return;
    const { rows } = await tx.query('SELECT reservation_id FROM orders WHERE id=$1', [id]);
    await tx.query(`SELECT id FROM reservations WHERE id=$1 FOR UPDATE`, [rows[0].reservation_id]);
    await tx.query(`UPDATE reservations SET status='RELEASED', closed_at=now() WHERE id=$1`, [rows[0].reservation_id]);
    await respond(tx, id, 402);
    await releaseLines(tx, rows[0].reservation_id);   // stock rows last: locked only until COMMIT
    crashPoint('release_uncommitted');
  });
}

/** PAID -> CONFIRMED: held units become sold at exactly the held nodes. Cannot run out of stock. */
async function allocateAndConfirm(db: Db, id: string, lease: Lease) {
  await withTx(db, async (tx) => {
    if (!(await transition(tx, id, 'PAID', 'CONFIRMED', lease, 'allocated'))) return;
    const { rows } = await tx.query('SELECT reservation_id FROM orders WHERE id=$1', [id]);
    const resId = rows[0].reservation_id;
    await tx.query(`SELECT id FROM reservations WHERE id=$1 FOR UPDATE`, [resId]);
    const { rows: lines } = await tx.query(
      `INSERT INTO allocations (order_id, sku, node_id, qty)
       SELECT $1, sku, node_id, qty FROM reservation_lines WHERE reservation_id=$2
       RETURNING sku, node_id, qty`, [id, resId]);
    await tx.query(`UPDATE reservations SET status='CONSUMED', closed_at=now() WHERE id=$1`, [resId]);
    await respond(tx, id, 201);
    // stock rows last, in (sku, node) order: each is locked only until COMMIT
    lines.sort((x, y) => (x.sku === y.sku ? (x.node_id < y.node_id ? -1 : 1) : x.sku < y.sku ? -1 : 1));
    for (const l of lines) {
      await tx.query('UPDATE stock SET reserved = reserved - $3, sold = sold + $3 WHERE sku=$1 AND node_id=$2',
        [l.sku, l.node_id, l.qty]);
    }
  });
}

/** Hand the order to the reconciler: drop the lease, retry after a backoff. Only from PAYMENT_UNKNOWN, only by this claim. */
async function parkUnknown(db: Db, id: string, lease: Lease, attempts: number) {
  const backoff = Math.min(30, 2 ** Math.min(attempts, 5)) * 0.5;
  await db.query(
    `UPDATE orders SET lease_owner=NULL, lease_token=NULL, attempts = attempts + 1, lease_until = now() + make_interval(secs => $3)
      WHERE id=$1 AND lease_token=$2 AND state='PAYMENT_UNKNOWN'`, [id, lease.token, backoff]);
}

/**
 * Push this order's lease forward, only if this replica still owns it and the
 * order is still open. A replica that lost the lease renews nothing.
 */
export async function renewLease(db: Db, id: string, lease: Lease): Promise<boolean> {
  const r = await db.query(
    `UPDATE orders SET lease_until = now() + make_interval(secs => $3)
      WHERE id=$1 AND lease_token=$2 AND state = ANY($4)`,
    [id, lease.token, config.leaseSeconds, OPEN_STATES]);
  return r.rowCount === 1;
}

/**
 * Drive one order forward from whatever state is persisted.
 * Used both in-process right after POST /checkout and by the recovery worker
 * after a crash. Every step is safe to repeat.
 */
export async function drive(db: Db, pay: PaymentProvider, id: string, lease: Lease): Promise<void> {
  // Heartbeat: a step can take longer than the lease (a slow payment call), so
  // keep renewing while we work. If this process dies, the renewals stop and
  // another replica takes over within leaseSeconds. Correctness never depends
  // on this: every write below is fenced by the lease token.
  const beat = setInterval(() => { renewLease(db, id, lease).catch(() => {}); }, config.leaseRenewMs);
  try {
    await driveSteps(db, pay, id, lease);
  } finally {
    clearInterval(beat);
  }
}

async function driveSteps(db: Db, pay: PaymentProvider, id: string, lease: Lease): Promise<void> {
  for (let step = 0; step < 10; step++) {
    const { rows } = await db.query('SELECT state, amount_minor, lease_token, attempts FROM orders WHERE id=$1', [id]);
    const o = rows[0];
    if (!o || o.lease_token !== lease.token) return;
    const state = o.state as OrderState;

    switch (state) {
      case 'RESERVATION_CONFIRMED':
        if (!(await transition(db, id, state, 'PAYMENT_PENDING', lease))) return;
        break;

      case 'PAYMENT_PENDING': {
        // Safe to (re)send after a crash: the provider is idempotent on the order id.
        crashPoint('before_charge');
        const r = await pay.charge(id, Number(o.amount_minor));
        crashPoint('after_charge');
        if (r === 'charged') { if (!(await transition(db, id, state, 'PAID', lease, 'charged'))) return; }
        else if (r === 'declined') { await failAndRelease(db, id, state, 'PAYMENT_DECLINED', lease, 'declined'); return; }
        else {
          await withTx(db, async (tx) => {
            if (await transition(tx, id, state, 'PAYMENT_UNKNOWN', lease, 'timeout')) await respond(tx, id, 202);
          });
          crashPoint('after_unknown');
          await parkUnknown(db, id, lease, 0);
          return;
        }
        break;
      }

      case 'PAYMENT_UNKNOWN': {
        // Never guess. Ask the provider for a definite answer (and fence late charges).
        const r = await pay.reconcile(id);
        if (r === 'charged') { if (!(await transition(db, id, state, 'PAID', lease, 'reconciled:charged'))) return; }
        else if (r === 'not_charged') { await failAndRelease(db, id, state, 'PAYMENT_FAILED', lease, 'reconciled:not_charged'); return; }
        else { await parkUnknown(db, id, lease, Number(o.attempts) + 1); return; }
        break;
      }

      case 'PAID':
        crashPoint('after_paid');
        await allocateAndConfirm(db, id, lease);
        break;

      default:
        return; // terminal
    }
  }
}
