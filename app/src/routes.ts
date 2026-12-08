import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Db } from './db.js';
import { withTx } from './db.js';
import { claim, complete, hashRequest, waitForResponse, type StoredResponse } from './idempotency.js';
import { reserve } from './inventory/reserve.js';
import { checkout, orderView, type CheckoutBody } from './checkout/saga.js';
import type { PaymentProvider } from './payment/client.js';
import { config } from './config.js';
import { shippingSavings } from './savings.js';
import { unknownBacklog } from './workers.js';
import { crashPoint } from './faults.js';

const send = (reply: FastifyReply, r: StoredResponse) => reply.code(r.statusCode).send(r.body);

function validLines(lines: unknown): string | null {
  if (!Array.isArray(lines) || lines.length === 0 || lines.length > 50) return 'lines must be a non-empty array (max 50)';
  for (const l of lines as any[]) {
    if (typeof l?.sku !== 'string' || !Number.isInteger(l?.qty) || l.qty < 1 || l.qty > 1000) return 'each line needs sku:string and qty:int 1..1000';
  }
  return null;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);

function validDest(d: any): string | null {
  if (d === undefined) return null;
  return Number.isFinite(d?.x) && Number.isFinite(d?.y) ? null : 'destination must be {x:number, y:number} in km';
}

export function registerRoutes(app: FastifyInstance, db: Db, pay: PaymentProvider) {
  const idemKey = (req: any, reply: FastifyReply): string | null => {
    const k = req.headers['idempotency-key'];
    if (typeof k !== 'string' || k.length === 0 || k.length > 200) {
      reply.code(400).send({ error: 'IDEMPOTENCY_KEY_REQUIRED' });
      return null;
    }
    return k;
  };

  app.get('/health', async () => {
    await db.query('SELECT 1');
    return { ok: true, replica: config.replicaId };
  });

  /** Hold a cart for HOLD_TTL_SECONDS. One transaction: key + stock + hold + stored response. */
  app.post('/reservations', async (req, reply) => {
    const key = idemKey(req, reply); if (!key) return;
    const body = req.body as any;
    const bad = validLines(body?.lines) ?? validDest(body?.destination);
    if (bad) return reply.code(400).send({ error: 'BAD_REQUEST', message: bad });

    const out = await withTx(db, async (tx): Promise<StoredResponse | 'wait'> => {
      const c = await claim(tx, 'reservations', key, hashRequest(body));
      if (c.kind === 'replay') return c.response;
      if (c.kind === 'mismatch') return { statusCode: 422, body: { error: 'IDEMPOTENCY_KEY_REUSED' } };
      if (c.kind === 'in_progress') return 'wait';
      let res: StoredResponse | null = null;
      // the response is stored before the stock is taken (see reserve): it commits with the hold or not at all
      const r = await reserve(tx, body.lines, body.destination ?? { x: 0, y: 0 }, 'HELD', async (p) => {
        res = { statusCode: 201, body: {
          reservation_id: p.reservationId, status: 'HELD', expires_at: p.expiresAt, amount_minor: p.amountMinor,
          lines: p.result.plan!.assignments.map((a) => ({ sku: a.sku, node_id: a.nodeId, qty: a.qty })),
          shipments: p.result.plan!.shipments, total_km: p.result.plan!.totalKm } };
        await complete(tx, 'reservations', key, res);
      });
      if (!r.ok) {
        res = { statusCode: r.code === 'OUT_OF_STOCK' ? 409 : 422, body: { error: r.code, detail: r.detail } };
        await complete(tx, 'reservations', key, res);
      }
      crashPoint('hold_uncommitted');
      return res!;
    });
    if (out === 'wait') {
      const r = await waitForResponse(db, 'reservations', key);
      return r ? send(reply, r) : reply.code(503).header('retry-after', '1').send({ error: 'REQUEST_IN_PROGRESS' });
    }
    return send(reply, out);
  });

  app.get('/reservations/:id', async (req, reply) => {
    const { id } = req.params as any;
    if (!isUuid(id)) return reply.code(404).send({ error: 'NOT_FOUND' });
    const { rows } = await db.query(
      `SELECT id, status, amount_minor, created_at, expires_at, closed_at, plan FROM reservations WHERE id=$1`, [id]);
    if (!rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    const { rows: lines } = await db.query(
      'SELECT sku, node_id, qty FROM reservation_lines WHERE reservation_id=$1 ORDER BY sku, node_id', [rows[0].id]);
    return { ...rows[0], lines };
  });

  app.post('/checkout', async (req, reply) => {
    const key = idemKey(req, reply); if (!key) return;
    const body = (req.body ?? {}) as CheckoutBody;
    if (body.reservation_id !== undefined) {
      if (!isUuid(body.reservation_id)) return reply.code(400).send({ error: 'BAD_REQUEST', message: 'reservation_id must be a uuid' });
      if (body.lines !== undefined) return reply.code(400).send({ error: 'BAD_REQUEST', message: 'send reservation_id or lines, not both' });
    } else {
      const bad = validLines(body.lines) ?? validDest(body.destination);
      if (bad) return reply.code(400).send({ error: 'BAD_REQUEST', message: `reservation_id or ${bad}` });
    }
    const res = await checkout(db, pay, key, body);
    if (res.statusCode === 503) reply.header('retry-after', '1');
    return send(reply, res);
  });

  app.get('/orders/:id', async (req, reply) => {
    const { id } = req.params as any;
    if (!isUuid(id)) return reply.code(404).send({ error: 'NOT_FOUND' });
    const v = await orderView(db, id);
    return v ?? reply.code(404).send({ error: 'NOT_FOUND' });
  });

  /** "Why this node": the stored allocation explanation for an order. */
  app.get('/orders/:id/allocation', async (req, reply) => {
    const { id } = req.params as any;
    if (!isUuid(id)) return reply.code(404).send({ error: 'NOT_FOUND' });
    const { rows } = await db.query(
      `SELECT o.id, o.state, r.plan, r.dest_x, r.dest_y FROM orders o JOIN reservations r ON r.id=o.reservation_id
        WHERE o.id=$1`, [id]);
    if (!rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { order_id: rows[0].id, status: rows[0].state, destination: { x: rows[0].dest_x, y: rows[0].dest_y }, ...rows[0].plan };
  });

  app.get('/orders', async (req) => {
    const q = req.query as any;
    const limit = Math.min(Number(q.limit ?? 50), 500);
    const { rows } = await db.query(
      `SELECT o.id, o.state, o.amount_minor, o.created_at, o.updated_at,
              (SELECT count(DISTINCT node_id) FROM reservation_lines rl WHERE rl.reservation_id=o.reservation_id) AS shipments
         FROM orders o WHERE ($1::text IS NULL OR o.state=$1) ORDER BY o.created_at DESC LIMIT $2`,
      [q.state ?? null, limit]);
    return rows;
  });

  app.get('/nodes', async () => (await db.query('SELECT * FROM nodes ORDER BY kind, id')).rows);

  app.get('/inventory', async (req) => {
    const sku = (req.query as any).sku ?? null;
    const { rows } = await db.query(
      `SELECT s.sku, s.node_id, n.kind, s.initial, s.safety, s.reserved, s.sold,
              s.initial - s.reserved - s.sold AS available,
              greatest(s.initial - s.reserved - s.sold - s.safety, 0) AS sellable
         FROM stock s JOIN nodes n ON n.id=s.node_id
        WHERE ($1::text IS NULL OR s.sku=$1) AND s.initial > 0 ORDER BY s.sku, s.node_id`, [sku]);
    return rows;
  });

  app.get('/inventory/nodes', async () => (await db.query(
    `SELECT s.node_id, sum(s.initial)::int AS initial, sum(s.reserved)::int AS reserved, sum(s.sold)::int AS sold,
            sum(greatest(s.initial - s.reserved - s.sold - s.safety,0))::int AS sellable, sum(s.safety)::int AS safety
       FROM stock s GROUP BY s.node_id`)).rows);

  app.get('/inventory/summary', async () => (await db.query(
    `SELECT k.sku, k.name, k.price_minor, sum(s.initial)::int AS initial, sum(s.safety)::int AS safety,
            sum(s.reserved)::int AS reserved, sum(s.sold)::int AS sold,
            sum(s.initial - s.reserved - s.sold)::int AS available,
            sum(greatest(s.initial - s.reserved - s.sold - s.safety,0))::int AS sellable,
            count(*) FILTER (WHERE s.initial > 0)::int AS nodes
       FROM skus k JOIN stock s ON s.sku=k.sku GROUP BY k.sku ORDER BY k.sku`)).rows);

  app.get('/stats/savings', async () => shippingSavings(db, config.parcelCostMinor));

  app.get('/stats', async () => {
    const [orders, stock, holds, recent] = await Promise.all([
      db.query(`SELECT state, count(*)::int AS n, coalesce(sum(amount_minor),0)::bigint AS amount FROM orders GROUP BY state`),
      db.query(`SELECT coalesce(sum(initial),0)::int AS initial, coalesce(sum(reserved),0)::int AS reserved,
                       coalesce(sum(sold),0)::int AS sold FROM stock`),
      db.query(`SELECT status, count(*)::int AS n FROM reservations GROUP BY status`),
      db.query(`SELECT date_trunc('second', created_at) AS t, count(*)::int AS n FROM orders
                 WHERE created_at > now() - interval '60 seconds' GROUP BY 1 ORDER BY 1`),
    ]);
    const shipments = await db.query(
      `SELECT avg(c)::float AS avg, count(*) FILTER (WHERE c > 1)::int AS split, count(*)::int AS n
         FROM (SELECT count(DISTINCT node_id) c FROM allocations GROUP BY order_id) x`);
    const unknown = await unknownBacklog(db);
    return { orders: orders.rows, stock: stock.rows[0], holds: holds.rows, per_second: recent.rows,
      payment_unknown: { ...unknown, alert_after_s: config.unknownAlertSeconds },
      shipments: shipments.rows[0], replica: config.replicaId, hold_ttl_seconds: config.holdTtlSeconds };
  });

  /** In-app invariant probe for the dashboard. harness/ has its own independent checker. */
  app.get('/invariants', async () => {
    const q = async (sql: string) => (await db.query(sql)).rows;
    const reservedMismatch = await q(
      `SELECT s.sku, s.node_id, s.reserved, coalesce(h.q,0)::int AS from_holds FROM stock s
         LEFT JOIN (SELECT rl.sku, rl.node_id, sum(rl.qty) q FROM reservation_lines rl
                      JOIN reservations r ON r.id=rl.reservation_id WHERE r.status IN ('HELD','CHECKOUT')
                     GROUP BY 1,2) h ON h.sku=s.sku AND h.node_id=s.node_id
        WHERE s.reserved <> coalesce(h.q,0) LIMIT 20`);
    const soldMismatch = await q(
      `SELECT s.sku, s.node_id, s.sold, coalesce(a.q,0)::int AS from_allocations FROM stock s
         LEFT JOIN (SELECT sku, node_id, sum(qty) q FROM allocations GROUP BY 1,2) a ON a.sku=s.sku AND a.node_id=s.node_id
        WHERE s.sold <> coalesce(a.q,0) LIMIT 20`);
    const belowSafety = await q(`SELECT sku, node_id FROM stock WHERE initial - reserved - sold < safety LIMIT 20`);
    const expiredStillHeld = await q(
      `SELECT count(*)::int AS n FROM reservations WHERE status='HELD' AND expires_at < now() - interval '10 seconds'`);
    const checks = [
      { name: 'sold + reserved + available = initial (ledger-backed)', ok: reservedMismatch.length === 0 && soldMismatch.length === 0, detail: { reservedMismatch, soldMismatch } },
      { name: 'no node below safety stock', ok: belowSafety.length === 0, detail: belowSafety },
      { name: 'expired holds released', ok: expiredStillHeld[0].n === 0, detail: expiredStillHeld[0] },
    ];
    return { ok: checks.every((c) => c.ok), checks, at: new Date().toISOString() };
  });
}
