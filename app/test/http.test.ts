/**
 * Through the HTTP layer (routes, validation, error mapping), with two app
 * instances on two pools standing in for the two replicas.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { setupDb, reset, fixture, FakePayment } from './helpers.js';
import type { Db } from '../src/db.js';
import { buildApp } from '../src/app.js';

let a: Db, b: Db, r1: FastifyInstance, r2: FastifyInstance;
let pay: FakePayment;

beforeAll(async () => { ({ a, b } = await setupDb()); });
afterAll(async () => { await a.end(); await b.end(); });
beforeEach(async () => {
  await reset(a);
  pay = new FakePayment();
  r1 = buildApp(a, pay, { logger: false });
  r2 = buildApp(b, pay, { logger: false });
  await fixture(a, {
    nodes: [['W1', 10], ['W2', 40], ['S7', 5]],
    skus: [['A', 1000], ['B', 2000], ['C', 3000]],
    stock: [['A', 'W1', 10], ['B', 'W1', 10], ['C', 'S7', 10], ['A', 'W2', 10], ['B', 'W2', 10], ['C', 'W2', 10]],
  });
});

const post = (app: FastifyInstance, url: string, key: string | null, payload: unknown) =>
  app.inject({ method: 'POST', url, payload: payload as any, headers: key ? { 'idempotency-key': key } : {} });

describe('HTTP: validation is never mistaken for an outage', () => {
  it('every write needs an Idempotency-Key', async () => {
    const res = await post(r1, '/reservations', null, { lines: [{ sku: 'A', qty: 1 }] });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  it('a malformed reservation_id is a 400 (not a retryable 503), and leaves no key behind', async () => {
    const res = await post(r1, '/checkout', 'k-bad', { reservation_id: 'not-a-uuid' });
    expect(res.statusCode).toBe(400);
    expect(res.headers['retry-after']).toBeUndefined();
    expect((await a.query('SELECT count(*)::int n FROM idempotency')).rows[0].n).toBe(0);
  });

  it('bad ids on reads are 404, bad carts and destinations are 400', async () => {
    expect((await r1.inject({ url: '/orders/nope' })).statusCode).toBe(404);
    expect((await r1.inject({ url: '/orders/nope/allocation' })).statusCode).toBe(404);
    expect((await r1.inject({ url: '/reservations/nope' })).statusCode).toBe(404);
    expect((await post(r1, '/reservations', 'k1', { lines: [{ sku: 'A', qty: 0 }] })).statusCode).toBe(400);
    expect((await post(r1, '/reservations', 'k2', { lines: [{ sku: 'A', qty: 1 }], destination: { x: '5', y: 1 } })).statusCode).toBe(400);
    expect((await post(r1, '/reservations', 'k3', { lines: [{ sku: 'ZZZ', qty: 1 }] })).statusCode).toBe(422);
  });
});

describe('HTTP: idempotency across replicas', () => {
  it('a retry on the other replica with the same body in another key order replays the exact response', async () => {
    const first = await post(r1, '/reservations', 'k-77', { lines: [{ sku: 'A', qty: 1 }], destination: { x: 0, y: 0 } });
    const again = await post(r2, '/reservations', 'k-77', { destination: { y: 0, x: 0 }, lines: [{ qty: 1, sku: 'A' }] });
    expect(first.statusCode).toBe(201);
    expect(again.statusCode).toBe(201);
    expect(again.body).toBe(first.body);
    expect((await a.query('SELECT count(*)::int n FROM reservations')).rows[0].n).toBe(1);
  });

  it('two-step checkout: hold on one replica, pay on the other, replay is byte-identical', async () => {
    const hold = await post(r1, '/reservations', 'h1', { lines: [{ sku: 'A', qty: 1 }, { sku: 'B', qty: 1 }, { sku: 'C', qty: 1 }] });
    const rid = hold.json().reservation_id;
    const co = await post(r2, '/checkout', 'c1', { reservation_id: rid });
    expect(co.statusCode).toBe(201);
    expect(co.json()).toMatchObject({ status: 'CONFIRMED', shipments: 1 });
    const replay = await post(r1, '/checkout', 'c1', { reservation_id: rid });
    expect(replay.statusCode).toBe(201);
    expect(replay.body).toBe(co.body);
  });

  it('"why this node" explains the fewest-shipments choice against greedy', async () => {
    const co = await post(r1, '/checkout', 'c2', { lines: [{ sku: 'A', qty: 1 }, { sku: 'B', qty: 1 }, { sku: 'C', qty: 1 }] });
    const why = (await r1.inject({ url: `/orders/${co.json().order_id}/allocation` })).json();
    expect(why.chosen.map((c: any) => c.node)).toEqual(['W2']);
    expect(why.greedy.nodes.sort()).toEqual(['S7', 'W1']);
    expect(why.beat_greedy).toBe(true);
  });

  it('worked example, safety stock: S7 has 3 of A with safety 2, so a cart of 2 goes elsewhere and the API says why', async () => {
    await a.query(`INSERT INTO stock (sku, node_id, initial, safety) VALUES ('A','S7',3,2)`);
    const co = await post(r1, '/checkout', 'c3', { lines: [{ sku: 'A', qty: 2 }] });
    expect(co.statusCode).toBe(201);
    const why = (await r1.inject({ url: `/orders/${co.json().order_id}/allocation` })).json();
    expect(why.chosen.map((c: any) => c.node)).toEqual(['W1']);
    const s7 = why.nearest_rejected.find((n: any) => n.node === 'S7');
    expect(s7).toMatchObject({ reason: 'safety_stock_reserved_for_stores', safety_blocked_skus: ['A'], sellable: { A: 1 }, safety_held: { A: 2 } });
  });
});
