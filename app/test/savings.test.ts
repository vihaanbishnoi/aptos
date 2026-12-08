import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { setupDb, reset, fixture, FakePayment } from './helpers.js';
import type { Db } from '../src/db.js';
import { checkout } from '../src/checkout/saga.js';
import { shippingSavings } from '../src/savings.js';

let a: Db, b: Db;
beforeAll(async () => { ({ a, b } = await setupDb()); });
afterAll(async () => { await a.end(); await b.end(); });
beforeEach(async () => { await reset(a); });

const dest = { x: 0, y: 0 };

describe('shipping savings against greedy', () => {
  it('counts parcels saved only on confirmed orders, from the plans stored at hold time', async () => {
    // Nearest node for each line: A from W1 (10 km), B from W2 (20 km) = 2 parcels, 30 km.
    // S1 (30 km) stocks both, so the optimiser ships 1 parcel, 30 km.
    await fixture(a, {
      nodes: [['W1', 10], ['W2', 20], ['S1', 30]], skus: [['A', 1000], ['B', 2000]],
      stock: [['A', 'W1', 5], ['B', 'W2', 5], ['A', 'S1', 5], ['B', 'S1', 5]],
    });
    const pay = new FakePayment();
    const cart = { lines: [{ sku: 'A', qty: 1 }, { sku: 'B', qty: 1 }], destination: dest };

    const ok1 = await checkout(a, pay, 'k1', cart);
    const ok2 = await checkout(b, pay, 'k2', cart);
    pay.next = 'declined';
    const declined = await checkout(a, pay, 'k3', cart);
    expect([ok1.statusCode, ok2.statusCode, declined.statusCode]).toEqual([201, 201, 402]);

    const s = await shippingSavings(a, 800);
    expect(s).toMatchObject({
      orders: 2, compared: 2, greedy_could_not_fill: 0, beat_greedy: 2,
      parcels: 2, greedy_parcels: 4, parcels_saved: 2, km_saved: 0, cost_saved_minor: 1600,
    });
  });

  it('is all zeros before any order is confirmed', async () => {
    expect(await shippingSavings(a, 800)).toMatchObject({ orders: 0, parcels_saved: 0, cost_saved_minor: 0 });
  });
});
