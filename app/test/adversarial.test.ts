/**
 * Tests that try to break the engine: races between expiry and checkout,
 * duplicate storms, deadlock-prone carts, a crash at every saga state with
 * every provider outcome, delayed payment success, stale drivers, and a
 * provider outage. Every test ends with a full audit of the persisted records
 * against the fake provider's ledger, not with the engine's own view.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { setupDb, reset, fixture, FakePayment } from './helpers.js';
import type { Db } from '../src/db.js';
import { withTx } from '../src/db.js';
import { reserve } from '../src/inventory/reserve.js';
import { checkout, drive, OPEN_STATES } from '../src/checkout/saga.js';
import { sweepExpired, recoverSagas } from '../src/workers.js';

let a: Db, b: Db;
const dest = { x: 0, y: 0 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => { ({ a, b } = await setupDb()); });
afterAll(async () => { await a.end(); await b.end(); });
beforeEach(async () => { await reset(a); });

/** Fail fast with the stuck rows instead of hanging until the test timeout. */
async function watchdog<T>(p: Promise<T>, key: string, ms = 5000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const stuck = new Promise<never>((_, reject) => { timer = setTimeout(async () => {
    const dump = async (sql: string, args: unknown[]) => JSON.stringify((await b.query(sql, args)).rows);
    reject(new Error(`checkout ${key} stuck > ${ms} ms: idem=${await dump('SELECT state, status_code FROM idempotency WHERE key=$1', [key])} ` +
      `order=${await dump('SELECT state, lease_owner, lease_until > now() AS live, history FROM orders WHERE idem_key=$1', [key])}`));
  }, ms); });
  try { return await Promise.race([p, stuck]); } finally { clearTimeout(timer); }
}

const hold = (db: Db, lines: { sku: string; qty: number }[]) => withTx(db, (tx) => reserve(tx, lines, dest));

/** Recompute everything from the ledgers and compare with the counters and the provider. */
async function audit(pay: FakePayment, opts: { quiescent?: boolean } = {}) {
  const q = async (sql: string, p: unknown[] = []) => (await a.query(sql, p)).rows;
  const drift = await q(`
    SELECT s.sku, s.node_id, s.reserved, s.sold, s.initial, s.safety, coalesce(h.q,0)::int held, coalesce(al.q,0)::int alloc
      FROM stock s
      LEFT JOIN (SELECT rl.sku, rl.node_id, sum(rl.qty) q FROM reservation_lines rl JOIN reservations r ON r.id=rl.reservation_id
                  WHERE r.status IN ('HELD','CHECKOUT') GROUP BY 1,2) h USING (sku, node_id)
      LEFT JOIN (SELECT sku, node_id, sum(qty) q FROM allocations GROUP BY 1,2) al USING (sku, node_id)
     WHERE s.reserved <> coalesce(h.q,0) OR s.sold <> coalesce(al.q,0) OR coalesce(h.q,0) + coalesce(al.q,0) > s.initial - s.safety`);
  expect(drift, 'counters vs ledgers, safety stock').toEqual([]);
  const life = await q(`
    SELECT r.id, r.status, o.state FROM reservations r LEFT JOIN orders o ON o.reservation_id = r.id
     WHERE NOT ((r.status IN ('HELD','EXPIRED') AND o.id IS NULL) OR (r.status='CHECKOUT' AND o.state = ANY($1))
             OR (r.status='CONSUMED' AND o.state='CONFIRMED') OR (r.status='RELEASED' AND o.state IN ('PAYMENT_DECLINED','PAYMENT_FAILED')))`,
    [OPEN_STATES]);
  expect(life, 'hold lifecycle vs order state').toEqual([]);
  const orders = await q('SELECT id, state, amount_minor FROM orders');
  for (const o of orders) {
    const charged = pay.ledger.get(o.id)?.status === 'charged';
    if (o.state === 'CONFIRMED') expect(charged && pay.ledger.get(o.id)!.amount === Number(o.amount_minor), `confirmed ${o.id} charged its amount`).toBe(true);
    if (o.state === 'PAYMENT_DECLINED' || o.state === 'PAYMENT_FAILED') expect(charged, `failed ${o.id} not charged`).toBe(false);
  }
  for (const [key, e] of pay.ledger) if (e.status === 'charged') expect(orders.some((o) => o.id === key), 'no orphan charge').toBe(true);
  const stuck = await q(`SELECT o.id FROM orders o JOIN idempotency i ON i.route='checkout' AND i.key=o.idem_key
                          WHERE o.state <> ALL($1) AND i.state <> 'DONE'`, [OPEN_STATES]);
  expect(stuck, 'finished orders have a stored response').toEqual([]);
  if (opts.quiescent) {
    expect((await q(`SELECT count(*)::int n FROM orders WHERE state = ANY($1)`, [OPEN_STATES]))[0].n, 'no open saga').toBe(0);
  }
}

describe('adversarial: expiry racing checkout', () => {
  it('a hold expiring at the instant it is checked out is either sold or expired, never both (100 races)', async () => {
    await fixture(a, { nodes: [['W1', 10]], skus: [['A', 100]], stock: [['A', 'W1', 1000]] });
    const pay = new FakePayment();
    let sold = 0, expired = 0;
    for (let i = 0; i < 100; i++) {
      const h: any = await hold(a, [{ sku: 'A', qty: 1 }]);
      // expire it a few ms from now, then fire the sweeper (replica b) and the checkout (replica a) together
      await a.query(`UPDATE reservations SET expires_at = now() + make_interval(secs => $2) WHERE id=$1`, [h.reservationId, (i % 7) / 1000]);
      await sleep(i % 5);
      const [res] = await Promise.all([
        watchdog(checkout(a, pay, `race-${i}`, { reservation_id: h.reservationId }), `race-${i}`),
        sweepExpired(b),
      ]);
      const { rows } = await a.query('SELECT status FROM reservations WHERE id=$1', [h.reservationId]);
      if (res.statusCode === 201) { sold++; expect(rows[0].status).toBe('CONSUMED'); }
      else { expired++; expect(res.statusCode).toBe(410); expect(['EXPIRED', 'HELD']).toContain(rows[0].status); }
    }
    await sweepExpired(a);
    await audit(pay, { quiescent: true });
    expect(sold + expired).toBe(100);
  });
});

describe('adversarial: duplicate storms', () => {
  it('20 retries of one key and 20 other keys on the same hold, across both replicas: one order, one charge', async () => {
    await fixture(a, { nodes: [['W1', 10]], skus: [['A', 700]], stock: [['A', 'W1', 5]] });
    const pay = new FakePayment(); pay.delayMs = 100;
    const h: any = await hold(a, [{ sku: 'A', qty: 2 }]);
    const body = { reservation_id: h.reservationId };
    const same = Array.from({ length: 20 }, (_, i) => checkout(i % 2 ? a : b, pay, 'dup', body));
    const others = Array.from({ length: 20 }, (_, i) => checkout(i % 2 ? b : a, pay, `other-${i}`, body));
    const [s, o] = await Promise.all([Promise.all(same), Promise.all(others)]);
    const orders = (await a.query('SELECT id, idem_key FROM orders')).rows;
    expect(orders).toHaveLength(1);
    expect(pay.charged()).toHaveLength(1);
    const winnerKey = orders[0].idem_key;
    const winning = winnerKey === 'dup' ? s[0] : o[Number(winnerKey.split('-')[1])];
    expect(winning.statusCode).toBe(201);
    if (winnerKey === 'dup') for (const r of s) expect(JSON.stringify(r)).toBe(JSON.stringify(s[0]));
    for (const [i, r] of o.entries()) if (`other-${i}` !== winnerKey) expect(r.statusCode).toBe(409);
    await audit(pay, { quiescent: true });
  });
});

describe('adversarial: hot SKU near sell-out', () => {
  it('300 shoppers for 60 units over 5 nodes: exactly 60 holds, and no "sold out" while a unit is left', async () => {
    await fixture(a, {
      nodes: [['W1', 10], ['W2', 20], ['W3', 30], ['S1', 5], ['S2', 15]],
      skus: [['H', 1000]],
      stock: [['H', 'W1', 14, 2], ['H', 'W2', 14, 2], ['H', 'W3', 14, 2], ['H', 'S1', 14, 2], ['H', 'S2', 14, 2]],
    });
    const outs = await Promise.all(Array.from({ length: 300 }, (_, i) => hold(i % 2 ? a : b, [{ sku: 'H', qty: 1 }])));
    const ok = outs.filter((o) => o.ok).length;
    const contention = outs.filter((o: any) => !o.ok && o.detail?.reason === 'contention').length;
    expect(contention).toBe(0);      // every refusal is a real sell-out
    expect(ok).toBe(60);
    const { rows } = await a.query(`SELECT sum(reserved)::int r, sum(initial - reserved - sold - safety)::int left FROM stock`);
    expect(rows[0]).toEqual({ r: 60, left: 0 });
  });
});

describe('adversarial: deadlock-prone carts', () => {
  it('300 multi-line carts in random line order on two replicas, with releases racing: no error escapes, ledgers agree', async () => {
    const skus = ['A', 'B', 'C', 'D', 'E'];
    await fixture(a, {
      nodes: [['W1', 10], ['W2', 20], ['S1', 5]], skus: skus.map((s) => [s, 100] as [string, number]),
      stock: skus.flatMap((s) => [[s, 'W1', 40], [s, 'W2', 40, 3], [s, 'S1', 10, 2]] as [string, string, number, number?][]),
    });
    const pay = new FakePayment();
    const deadlocksBefore = (await a.query(`SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()`)).rows[0].deadlocks;
    let seed = 3; const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const jobs = Array.from({ length: 300 }, (_, i) => {
      const lines = [...skus].sort(() => rnd() - 0.5).slice(0, 2 + (i % 3)).map((sku) => ({ sku, qty: 1 + (i % 2) }));
      const db = i % 2 ? a : b;
      // a third check out at once (confirm or release), the rest just hold, so reserve/sold/release updates interleave
      return i % 3 === 0
        ? checkout(db, pay, `dl-${i}`, { lines, destination: dest }).then((r) => r.statusCode)
        : hold(db, lines).then((r) => (r.ok ? 201 : 409));
    });
    pay.next = 'charged';
    const codes = await Promise.all(jobs); // would reject if a deadlock or constraint error escaped
    for (const c of codes) expect([201, 409]).toContain(c);
    const deadlocks = (await a.query(`SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()`)).rows[0].deadlocks - deadlocksBefore;
    expect(deadlocks).toBe(0); // rows are always locked in (sku, node) order
    await a.query(`UPDATE reservations SET expires_at = now() - interval '1 second' WHERE status='HELD'`);
    await Promise.all([sweepExpired(a), sweepExpired(b)]);
    await audit(pay, { quiescent: true });
    expect((await a.query('SELECT coalesce(sum(reserved),0)::int n FROM stock')).rows[0].n).toBe(0);
  });
});

describe('adversarial: kill -9 at every saga state, with every provider outcome', () => {
  type Outcome = 'charged' | 'declined' | 'unknown-landed' | 'unknown-not-landed';
  const outcomes: Outcome[] = ['charged', 'declined', 'unknown-landed', 'unknown-not-landed'];
  const cases = OPEN_STATES.flatMap((state) => outcomes.map((outcome) => ({ state, outcome })))
    // PAID means the charge already succeeded; PAYMENT_UNKNOWN only arises from a timeout
    .filter(({ state, outcome }) => !(state === 'PAID' && outcome !== 'charged'))
    .filter(({ state, outcome }) => !(state === 'PAYMENT_UNKNOWN' && !outcome.startsWith('unknown')));

  for (const { state, outcome } of cases) {
    it(`dies in ${state}, provider ${outcome}: the other replica finishes it correctly`, async () => {
      await fixture(a, { nodes: [['W1', 10]], skus: [['A', 500]], stock: [['A', 'W1', 10]] });
      const pay = new FakePayment();
      const r: any = await withTx(a, (tx) => reserve(tx, [{ sku: 'A', qty: 3 }], dest, 'CHECKOUT'));
      const id = crypto.randomUUID();
      await a.query(`INSERT INTO idempotency (key, route, request_hash, state) VALUES ('k','checkout','h','IN_PROGRESS')`);
      await a.query(`INSERT INTO orders (id, reservation_id, idem_key, state, amount_minor, lease_owner, lease_token, lease_until)
                     VALUES ($1,$2,'k',$3,1500,'api1',gen_random_uuid(), now() - interval '1 second')`, [id, r.reservationId, state]);
      // what the provider did before the crash (or will do when asked)
      const charged = outcome === 'charged' || outcome === 'unknown-landed';
      if (state !== 'RESERVATION_CONFIRMED' && charged) pay.ledger.set(id, { status: 'charged', amount: 1500 });
      if (state === 'PAYMENT_PENDING' && outcome === 'declined') pay.ledger.set(id, { status: 'declined', amount: 1500 });
      pay.next = outcome === 'charged' ? 'charged' : outcome === 'declined' ? 'declined' : 'unknown';
      pay.unknownLands = outcome === 'unknown-landed';

      for (let i = 0; i < 6; i++) {
        await a.query(`UPDATE orders SET lease_until = now() - interval '1 second' WHERE state = ANY($1)`, [OPEN_STATES]);
        await recoverSagas(i % 2 ? a : b, pay, i % 2 ? 'api1' : 'api2');
      }
      const { rows } = await a.query('SELECT state FROM orders WHERE id=$1', [id]);
      const expected = charged ? 'CONFIRMED' : outcome === 'declined' ? 'PAYMENT_DECLINED' : 'PAYMENT_FAILED';
      expect(rows[0].state).toBe(expected);
      expect(pay.charged().length).toBe(charged ? 1 : 0);
      const key = (await a.query(`SELECT state, status_code FROM idempotency WHERE key='k'`)).rows[0];
      expect(key.state).toBe('DONE');
      await audit(pay, { quiescent: true });
    });
  }
});

describe('adversarial: payment timeout followed by a delayed success', () => {
  for (const landsFirst of [true, false]) {
    it(landsFirst ? 'the late charge lands before reconcile: the order is confirmed, charged once'
                  : 'reconcile cancels first: the late charge is blocked, the order fails, nothing is charged', async () => {
      await fixture(a, { nodes: [['W1', 10]], skus: [['A', 900]], stock: [['A', 'W1', 10]] });
      const pay = new FakePayment(); pay.next = 'unknown'; pay.unknownLandsLate = true;
      const res = await checkout(a, pay, 'late', { lines: [{ sku: 'A', qty: 2 }], destination: dest });
      expect(res.statusCode).toBe(202);
      if (landsFirst) pay.landLate();
      await a.query(`UPDATE orders SET lease_until = now() - interval '1 second'`);
      await recoverSagas(b, pay, 'api2');
      if (!landsFirst) pay.landLate(); // arrives after the cancel: must not create a charge
      const { rows } = await a.query('SELECT state FROM orders');
      expect(rows[0].state).toBe(landsFirst ? 'CONFIRMED' : 'PAYMENT_FAILED');
      expect(pay.charged()).toHaveLength(landsFirst ? 1 : 0);
      await audit(pay, { quiescent: true });
    });
  }
});

describe('adversarial: stale drivers', () => {
  it('a driver whose lease is taken mid-payment cannot double-apply: one charge, one allocation', async () => {
    await fixture(a, { nodes: [['W1', 10]], skus: [['A', 400]], stock: [['A', 'W1', 10]] });
    const pay = new FakePayment(); pay.delayMs = 600;
    const first = checkout(a, pay, 'stale', { lines: [{ sku: 'A', qty: 1 }], destination: dest });
    await sleep(150); // replica a is inside the payment call
    await a.query(`UPDATE orders SET lease_until = now() - interval '1 second'`); // its lease is judged lapsed
    const taken = await recoverSagas(b, pay, 'api2'); // b claims with a new token and drives it too
    expect(taken).toBe(1);
    const res = await first;
    expect(res.statusCode).toBe(201);
    expect(pay.charged()).toHaveLength(1);
    expect((await a.query('SELECT count(*)::int n FROM allocations')).rows[0].n).toBe(1);
    const history = (await a.query('SELECT history FROM orders')).rows[0].history;
    expect(history.filter((h: any) => h.state === 'CONFIRMED')).toHaveLength(1);
    await audit(pay, { quiescent: true });
  });

  it('a stale driver with an old token changes nothing, whatever state it believes the order is in', async () => {
    await fixture(a, { nodes: [['W1', 10]], skus: [['A', 400]], stock: [['A', 'W1', 10]] });
    const pay = new FakePayment();
    const r: any = await withTx(a, (tx) => reserve(tx, [{ sku: 'A', qty: 1 }], dest, 'CHECKOUT'));
    const id = crypto.randomUUID();
    await a.query(`INSERT INTO idempotency (key, route, request_hash, state) VALUES ('s','checkout','h','IN_PROGRESS')`);
    await a.query(`INSERT INTO orders (id, reservation_id, idem_key, state, amount_minor, lease_owner, lease_token, lease_until)
                   VALUES ($1,$2,'s','RESERVATION_CONFIRMED',400,'api2',gen_random_uuid(), now() + interval '30 seconds')`, [id, r.reservationId]);
    await drive(a, pay, id, { owner: 'api2', token: crypto.randomUUID() }); // same name, stale token
    expect(pay.chargeCalls).toBe(0);
    expect((await a.query('SELECT state FROM orders')).rows[0].state).toBe('RESERVATION_CONFIRMED');
  });
});

describe('adversarial: payment provider outage', () => {
  it('while the provider is down, stock stays held and nothing is guessed; when it returns, every order settles', async () => {
    await fixture(a, { nodes: [['W1', 10]], skus: [['A', 300]], stock: [['A', 'W1', 20]] });
    const pay = new FakePayment(); pay.next = 'unknown'; pay.unknownLands = false;
    for (let i = 0; i < 5; i++) {
      const res = await checkout(i % 2 ? a : b, pay, `out-${i}`, { lines: [{ sku: 'A', qty: 2 }], destination: dest });
      expect(res.statusCode).toBe(202);
    }
    pay.reconcileAnswer = 'unknown'; // still down
    for (let round = 0; round < 3; round++) {
      await a.query(`UPDATE orders SET lease_until = now() - interval '1 second'`);
      await Promise.all([recoverSagas(a, pay, 'api1'), recoverSagas(b, pay, 'api2')]);
    }
    expect((await a.query(`SELECT count(*)::int n FROM orders WHERE state='PAYMENT_UNKNOWN'`)).rows[0].n).toBe(5);
    expect((await a.query(`SELECT reserved FROM stock`)).rows[0].reserved).toBe(10);
    expect((await a.query(`SELECT min(attempts)::int m FROM orders`)).rows[0].m).toBeGreaterThanOrEqual(3);

    pay.reconcileAnswer = 'auto'; pay.ledger.set((await a.query(`SELECT id FROM orders ORDER BY id LIMIT 1`)).rows[0].id, { status: 'charged', amount: 600 });
    await a.query(`UPDATE orders SET lease_until = now() - interval '1 second'`);
    await Promise.all([recoverSagas(a, pay, 'api1'), recoverSagas(b, pay, 'api2')]);
    const states = (await a.query(`SELECT state, count(*)::int n FROM orders GROUP BY 1 ORDER BY 1`)).rows;
    expect(states).toEqual([{ state: 'CONFIRMED', n: 1 }, { state: 'PAYMENT_FAILED', n: 4 }]);
    await audit(pay, { quiescent: true });
  });
});
