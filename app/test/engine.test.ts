import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import { setupDb, reset, fixture, stockRow, FakePayment } from './helpers.js';
import type { Db } from '../src/db.js';
import { withTx } from '../src/db.js';
import { reserve } from '../src/inventory/reserve.js';
import { checkout, drive, renewLease } from '../src/checkout/saga.js';
import { sweepExpired, recoverSagas, unknownBacklog } from '../src/workers.js';
import { config } from '../src/config.js';

let a: Db, b: Db; // two pools = two replicas
const dest = { x: 0, y: 0 };

beforeAll(async () => { ({ a, b } = await setupDb()); });
afterAll(async () => { await a.end(); await b.end(); });
beforeEach(async () => { await reset(a); });

const hold = (db: Db, lines: { sku: string; qty: number }[]) => withTx(db, (tx) => reserve(tx, lines, dest));
const orderState = async (db: Db, id: string) => (await db.query('SELECT state FROM orders WHERE id=$1', [id])).rows[0]?.state;

describe('reservations and expiry', () => {
  it('holds stock, then returns it when the hold expires, without any API call', async () => {
    await fixture(a, { nodes: [['W1', 10]], skus: [['A', 100]], stock: [['A', 'W1', 10]] });
    const r = await hold(a, [{ sku: 'A', qty: 3 }]);
    expect(r.ok).toBe(true);
    expect(await stockRow(a, 'A', 'W1')).toMatchObject({ available: 7, reserved: 3 });

    await a.query(`UPDATE reservations SET expires_at = now() - interval '1 second'`);
    // both replicas sweep at the same time; the hold must be released exactly once
    const [n1, n2] = await Promise.all([sweepExpired(a), sweepExpired(b)]);
    expect(n1 + n2).toBe(1);
    expect(await stockRow(a, 'A', 'W1')).toMatchObject({ available: 10, reserved: 0 });
  });

  it('never lets online orders use safety stock', async () => {
    await fixture(a, { nodes: [['S7', 5], ['W9', 80]], skus: [['A', 100]], stock: [['A', 'S7', 3, 2], ['A', 'W9', 5]] });
    const r = await hold(a, [{ sku: 'A', qty: 2 }]);
    expect(r.ok && r.result.plan!.nodes).toEqual(['W9']); // S7 can only sell 1 online
    const r2 = await hold(a, [{ sku: 'A', qty: 1 }]);
    expect(r2.ok && r2.result.plan!.nodes).toEqual(['S7']);
    await hold(a, [{ sku: 'A', qty: 3 }]);
    const r4 = await hold(a, [{ sku: 'A', qty: 1 }]);
    expect(r4.ok).toBe(false);
    expect(await stockRow(a, 'A', 'S7')).toMatchObject({ reserved: 1, available: 2, safety: 2 });
  });

  it('zero oversell: 400 concurrent holds across two replicas on 60 units', async () => {
    await fixture(a, {
      nodes: [['W1', 10], ['W2', 20], ['S1', 5]], skus: [['A', 100], ['B', 100]],
      stock: [['A', 'W1', 20], ['A', 'W2', 10, 2], ['A', 'S1', 5, 1], ['B', 'W1', 15], ['B', 'S1', 10, 3]],
    });
    const attempts = Array.from({ length: 400 }, (_, i) =>
      hold(i % 2 ? a : b, i % 3 ? [{ sku: 'A', qty: 1 + (i % 2) }] : [{ sku: 'A', qty: 1 }, { sku: 'B', qty: 1 }]));
    const results = await Promise.all(attempts);
    const { rows } = await a.query(`SELECT sku, node_id, initial, safety, reserved, sold FROM stock`);
    for (const s of rows) expect(s.reserved + s.sold).toBeLessThanOrEqual(s.initial - s.safety);
    const heldA = results.filter((r) => r.ok).flatMap((r: any) => r.result.plan.assignments)
      .filter((x: any) => x.sku === 'A').reduce((s: number, x: any) => s + x.qty, 0);
    expect(heldA).toBe(20 + 8 + 4); // every sellable unit of A was sold exactly once, none twice
  });
});

describe('checkout saga', () => {
  let pay: FakePayment;
  beforeEach(async () => {
    pay = new FakePayment();
    await fixture(a, { nodes: [['W1', 10]], skus: [['A', 1250]], stock: [['A', 'W1', 10]] });
  });

  it('last-unit race: two replicas, same millisecond -> exactly one 201, the other 409', async () => {
    await a.query(`UPDATE stock SET initial = 1`);
    const body = { lines: [{ sku: 'A', qty: 1 }], destination: dest };
    const [r1, r2] = await Promise.all([checkout(a, pay, 'k1', body), checkout(b, pay, 'k2', body)]);
    expect([r1.statusCode, r2.statusCode].sort()).toEqual([201, 409]);
    expect((await stockRow(a, 'A', 'W1')).sold).toBe(1);
  });

  it('payment declined: hold released, no allocation, stock back to prior level', async () => {
    const r = await hold(a, [{ sku: 'A', qty: 3 }]);
    pay.next = 'declined';
    const res = await checkout(a, pay, 'k', { reservation_id: (r as any).reservationId });
    expect(res.statusCode).toBe(402);
    expect((res.body as any).status).toBe('PAYMENT_DECLINED');
    expect(await stockRow(a, 'A', 'W1')).toMatchObject({ available: 10, reserved: 0, sold: 0 });
    expect((await a.query('SELECT count(*)::int n FROM allocations')).rows[0].n).toBe(0);
  });

  it('payment unknown -> stock stays held; reconcile "charged" -> allocated & confirmed', async () => {
    const r = await hold(a, [{ sku: 'A', qty: 2 }]);
    pay.next = 'unknown'; pay.unknownLands = true;
    const res = await checkout(a, pay, 'k', { reservation_id: (r as any).reservationId });
    expect(res.statusCode).toBe(202);
    const id = (res.body as any).order_id;
    expect(await orderState(a, id)).toBe('PAYMENT_UNKNOWN');
    expect(await stockRow(a, 'A', 'W1')).toMatchObject({ reserved: 2, sold: 0 });
    expect((await unknownBacklog(a)).n).toBe(1); // measured, so a stuck provider raises an alert

    // even if the hold's TTL passes, an order in checkout is never expired by the sweeper
    await a.query(`UPDATE reservations SET expires_at = now() - interval '1 hour'`);
    expect(await sweepExpired(a)).toBe(0);

    await a.query(`UPDATE orders SET lease_until = now() - interval '1 second'`);
    await recoverSagas(b, pay, 'api2');
    expect(await orderState(a, id)).toBe('CONFIRMED');
    expect(await stockRow(a, 'A', 'W1')).toMatchObject({ reserved: 0, sold: 2 });
    expect(pay.charged()).toHaveLength(1);
  });

  it('payment unknown -> reconcile "not charged" -> released and failed, money adds up', async () => {
    const r = await hold(a, [{ sku: 'A', qty: 2 }]);
    pay.next = 'unknown'; pay.unknownLands = false;
    const res = await checkout(a, pay, 'k', { reservation_id: (r as any).reservationId });
    const id = (res.body as any).order_id;
    pay.reconcileAnswer = 'unknown'; // provider still unreachable: keep waiting, do not guess
    await a.query(`UPDATE orders SET lease_until = now() - interval '1 second'`);
    await recoverSagas(a, pay, 'api1');
    expect(await orderState(a, id)).toBe('PAYMENT_UNKNOWN');
    expect(await stockRow(a, 'A', 'W1')).toMatchObject({ reserved: 2 });

    pay.reconcileAnswer = 'auto';
    await a.query(`UPDATE orders SET lease_until = now() - interval '1 second'`);
    await recoverSagas(a, pay, 'api1');
    expect(await orderState(a, id)).toBe('PAYMENT_FAILED');
    expect(await stockRow(a, 'A', 'W1')).toMatchObject({ reserved: 0, sold: 0, available: 10 });
    expect(pay.charged()).toHaveLength(0);
  });

  it('idempotent replay while the first call is still running: one order, identical responses', async () => {
    pay.delayMs = 300;
    const body = { lines: [{ sku: 'A', qty: 1 }], destination: dest };
    const calls = Array.from({ length: 10 }, (_, i) => checkout(i % 2 ? a : b, pay, 'k-77', body));
    const results = await Promise.all(calls);
    const first = JSON.stringify(results[0]);
    for (const r of results) expect(JSON.stringify(r)).toBe(first);
    expect(results[0].statusCode).toBe(201);
    expect((await a.query('SELECT count(*)::int n FROM orders')).rows[0].n).toBe(1);
    expect(pay.chargeCalls).toBe(1);
  });

  it('same key with a different body is rejected', async () => {
    await checkout(a, pay, 'k', { lines: [{ sku: 'A', qty: 1 }], destination: dest });
    const r = await checkout(a, pay, 'k', { lines: [{ sku: 'A', qty: 2 }], destination: dest });
    expect(r.statusCode).toBe(422);
  });

  it('expired hold cannot be checked out', async () => {
    const r = await hold(a, [{ sku: 'A', qty: 1 }]);
    await a.query(`UPDATE reservations SET expires_at = now() - interval '1 second'`);
    const res = await checkout(a, pay, 'k', { reservation_id: (r as any).reservationId });
    expect(res.statusCode).toBe(410);
  });
});

describe('crash recovery (kill -9 simulated by abandoning a lease)', () => {
  let pay: FakePayment;
  beforeEach(async () => {
    pay = new FakePayment();
    await fixture(a, { nodes: [['W1', 10]], skus: [['A', 500]], stock: [['A', 'W1', 10]] });
  });

  /** Create an order exactly as POST /checkout step 1 would, owned by a replica that then "dies". */
  async function orphanAt(state: string) {
    const r: any = await withTx(a, (tx) => reserve(tx, [{ sku: 'A', qty: 4 }], dest, 'CHECKOUT'));
    const id = crypto.randomUUID();
    await a.query(`INSERT INTO idempotency (key, route, request_hash, state) VALUES ('dead-key','checkout','h','IN_PROGRESS')`);
    await a.query(
      `INSERT INTO orders (id, reservation_id, idem_key, state, amount_minor, lease_owner, lease_token, lease_until)
       VALUES ($1,$2,'dead-key',$3,2000,'api1-dead',$4, now() + interval '15 seconds')`, [id, r.reservationId, state, deadLease.token]);
    return id;
  }
  const deadLease = { owner: 'api1-dead', token: crypto.randomUUID() };

  it('killed after payment succeeded, before allocation: the other replica finishes it', async () => {
    const id = await orphanAt('PAID');
    pay.ledger.set(id, { status: 'charged', amount: 2000 });
    expect(await recoverSagas(b, pay, 'api2')).toBe(0); // lease still valid: hands off
    await a.query(`UPDATE orders SET lease_until = now() - interval '1 second'`);
    expect(await recoverSagas(b, pay, 'api2')).toBe(1);
    expect(await orderState(a, id)).toBe('CONFIRMED');
    expect(await stockRow(a, 'A', 'W1')).toMatchObject({ reserved: 0, sold: 4 });
    // the client's retry with the same key gets the recovered result
    const replay = await a.query(`SELECT status_code, body FROM idempotency WHERE key='dead-key'`);
    expect(replay.rows[0].status_code).toBe(201);
    expect(JSON.parse(replay.rows[0].body).order_id).toBe(id);
  });

  it('killed after the charge was sent but before the result was saved: re-charge is idempotent', async () => {
    const id = await orphanAt('PAYMENT_PENDING');
    pay.ledger.set(id, { status: 'charged', amount: 2000 }); // provider charged, we never heard back
    await a.query(`UPDATE orders SET lease_until = now() - interval '1 second'`);
    await recoverSagas(b, pay, 'api2');
    expect(await orderState(a, id)).toBe('CONFIRMED');
    expect(pay.charged()).toHaveLength(1);
  });

  it('two replicas recovering at once: each order resumed by exactly one, no double allocation', async () => {
    const ids = [];
    for (let i = 0; i < 2; i++) {
      const r: any = await withTx(a, (tx) => reserve(tx, [{ sku: 'A', qty: 2 }], dest, 'CHECKOUT'));
      const id = crypto.randomUUID(); ids.push(id);
      await a.query(`INSERT INTO idempotency (key, route, request_hash, state) VALUES ($1,'checkout','h','IN_PROGRESS')`, [`k${i}`]);
      await a.query(`INSERT INTO orders (id, reservation_id, idem_key, state, amount_minor, lease_owner, lease_until)
        VALUES ($1,$2,$3,'PAID',1000,'dead', now() - interval '1 second')`, [id, r.reservationId, `k${i}`]);
    }
    await Promise.all([recoverSagas(a, pay, 'api1'), recoverSagas(b, pay, 'api2')]);
    for (const id of ids) expect(await orderState(a, id)).toBe('CONFIRMED');
    expect(await stockRow(a, 'A', 'W1')).toMatchObject({ reserved: 0, sold: 4 });
    expect((await a.query('SELECT sum(qty)::int s FROM allocations')).rows[0].s).toBe(4);
  });

  describe('short leases with renewal', () => {
    const saved = { lease: config.leaseSeconds, renew: config.leaseRenewMs };
    beforeEach(() => { config.leaseSeconds = 1; config.leaseRenewMs = 200; });
    afterEach(() => { config.leaseSeconds = saved.lease; config.leaseRenewMs = saved.renew; });
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

    it('a slow payment longer than the lease is not taken over while its replica is alive', async () => {
      pay.delayMs = 2500; // 2.5 lease lengths
      const body = { lines: [{ sku: 'A', qty: 1 }], destination: dest };
      let stolen = 0, polling = true;
      const thief = (async () => { while (polling) { stolen += await recoverSagas(b, pay, 'api2'); await sleep(150); } })();
      const res = await checkout(a, pay, 'slow-1', body);
      polling = false; await thief;
      expect(res.statusCode).toBe(201);
      expect(stolen).toBe(0);
      expect(pay.chargeCalls).toBe(1);
      const { rows } = await a.query(`SELECT history FROM orders`);
      expect(new Set(rows[0].history.map((h: any) => h.by)).size).toBe(1); // one replica did every step
    });

    it('a crashed replica stops renewing, and its order is resumed within about one lease', async () => {
      const id = await orphanAt('PAID');
      await a.query(`UPDATE orders SET lease_until = now() + interval '1 second'`); // as a 1 s lease would leave it
      const t0 = Date.now();
      while ((await recoverSagas(b, pay, 'api2')) === 0) await sleep(100);
      const waited = Date.now() - t0;
      expect(await orderState(a, id)).toBe('CONFIRMED');
      expect(waited).toBeLessThan(1600);
    });

    it('only the owner can renew, and only while the order is open', async () => {
      const id = await orphanAt('PAID');
      expect(await renewLease(a, id, deadLease)).toBe(true);
      expect(await renewLease(a, id, { owner: 'api1-dead', token: crypto.randomUUID() })).toBe(false); // same name, other claim
      await a.query(`UPDATE orders SET state='CONFIRMED'`);
      expect(await renewLease(a, id, deadLease)).toBe(false);
    });
  });

  it('a replica that lost its lease cannot advance the saga (fencing)', async () => {
    const id = await orphanAt('PAID');
    await a.query(`UPDATE orders SET lease_owner='api2', lease_token=gen_random_uuid()`); // api2 took over
    await drive(a, pay, id, deadLease);                                                  // zombie api1 wakes up
    expect(await orderState(a, id)).toBe('PAID');
    expect(config.leaseSeconds).toBeGreaterThan(0);
  });

  it('fencing is per claim, not per replica name: a stalled driver loses to its own replica\'s recovery loop', async () => {
    const id = await orphanAt('PAID');
    await a.query(`UPDATE orders SET lease_until = now() - interval '1 second'`); // the driver stalled past its lease
    // api1-dead's recovery loop re-claims the order under the same name, with a new token
    await a.query(`UPDATE orders SET lease_token=gen_random_uuid(), lease_until = now() + interval '15 seconds'`);
    await drive(a, pay, id, deadLease); // the stalled driver resumes with its old token
    expect(await orderState(a, id)).toBe('PAID');
    expect((await a.query('SELECT count(*)::int n FROM allocations')).rows[0].n).toBe(0);
  });

  it('parking an unknown payment never touches an order that has moved on', async () => {
    const id = await orphanAt('PAYMENT_UNKNOWN');
    pay.reconcileAnswer = 'unknown';
    await a.query(`UPDATE orders SET lease_until = now() - interval '1 second'`);
    await recoverSagas(b, pay, 'api2'); // still unknown: parked, lease dropped
    const { rows } = await a.query('SELECT state, lease_owner, lease_token, attempts FROM orders WHERE id=$1', [id]);
    expect(rows[0]).toMatchObject({ state: 'PAYMENT_UNKNOWN', lease_owner: null, lease_token: null, attempts: 1 });
  });
});
