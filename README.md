# P1 — Omnichannel inventory reservation & allocation

[![CI](https://github.com/vihaanbishnoi/aptos/actions/workflows/ci.yml/badge.svg)](https://github.com/vihaanbishnoi/aptos/actions/workflows/ci.yml) Every push runs the type checks, the 36 tests against Postgres, and the kill -9 chaos run.

This is a reservation, checkout and allocation engine for a flash sale on scarce stock. It runs as two replicas behind a load balancer. All coordination between them goes through Postgres: row-level guarded updates, unique keys and leases.

- It never oversells, including across replicas.
- It never guesses about a payment that timed out.
- It finishes interrupted checkouts after a `kill -9`.
- It ships orders in the fewest shipments.

**Read first:** [`docs/DESIGN.md`](docs/DESIGN.md). It covers the hard core, data model, consistency model, failure modes and what was left out.

**To see it work in 5 minutes:** [`docs/WALKTHROUGH.md`](docs/WALKTHROUGH.md).

## Run it

You only need Docker.

```bash
docker compose up --build
```

| What | Where |
|---|---|
| Dashboard (live figures, allocation map, order inspector) | http://localhost:8080 |
| API through the load balancer (round robin over both replicas) | http://localhost:8080/api/… |
| Replica 1 / replica 2, directly | http://localhost:3001 · http://localhost:3002 |
| Mock payment provider (harness) | http://localhost:4000/ledger |
| Postgres | `localhost:55432`, user/password `app`/`app`, db `inventory` |

On first start, the `seed` service loads 5 warehouses, 200 stores and 50 scarce SKUs (1,184 units, of which 403 are store safety stock). It never wipes a database that already has data.

### The dashboard

Open it while `chaos.sh` runs to watch the engine work. Use **Place a test order** or **Send 25 orders** to drive it by hand.

- **Overview:**
  - Confirmed orders, revenue, units sold and shipments per order.
  - Shipping saved this sale: parcels and estimated cost saved against nearest-node shipping (`GET /stats/savings`).
  - The stock-integrity check (`GET /invariants`, recomputed every 3 s).
  - A map of the latest allocation: the customer, the nodes chosen, and any extra node greedy would have used.
  - The unit equation `sold + held + available = initial`.
  - Order outcomes.
- **Orders:** filter by outcome and open any order. Its sheet shows how far the checkout saga got, which replica ran each step, and why those nodes were chosen.
- **Inventory:** stock per SKU, split into sold, held, sellable online and safety stock.
- **Network:** every warehouse and store, sized by sellable stock. Nodes flash as new orders ship from them.
- The top bar shows whether each replica is up. Kill one, and its badge turns red until it is back.

## Prove it works

```bash
# 1. Hard-core test suite (concurrency, money, ordering, crash recovery, HTTP, savings): 36 tests
docker compose run --rm tests

# 2. Definition-of-done run: 5,000 checkouts on both replicas, kill -9 api1 mid-run,
#    replay 500 idempotency keys, check invariants, wait for holds to expire, check again
./harness/chaos.sh                 # about 7 minutes (waits for the 5-minute hold TTL)
SKIP_WAIT=1 ./harness/chaos.sh     # about 30 seconds, skips the expiry wait

# 3. Allocation vs the greedy baseline
docker compose run --rm harness npx tsx src/alloc-bench.ts

# 4. Repeat the chaos run 10 times: kill -9 api1, kill -9 api2, freeze the payment
#    provider, in rotation; then wait for every hold to expire (about 13 minutes)
./harness/chaos-repeat.sh

# 5. Same load on 205 nodes x 50 SKUs and on 1,020 nodes x 20,000 SKUs (1M stock rows)
./harness/scale.sh

# Pieces on their own
docker compose run --rm harness npx tsx src/load.ts --n 5000
docker compose run --rm harness npx tsx src/check.ts            # invariants now
docker compose run --rm harness npx tsx src/check.ts --wait 380 # wait until quiescent, then check
```

### Results on this machine (MacBook, Docker Desktop)

**Ten chaos runs in a row** (`./harness/chaos-repeat.sh`, 5,000 shoppers each, 250 in flight):

| Run | What failed | Checkouts in flight | Finished by the other replica | Client retries | Replays identical | Checkout p99 | Invariants |
|---|---|---|---|---|---|---|---|
| 1 | kill -9 api1 | 116 | 76 | 2,429 | 500 / 500 | 11.4 s | all hold |
| 2 | kill -9 api2 | 134 | 35 | 2,360 | 500 / 500 | 5.7 s | all hold |
| 3 | payment provider frozen 8 s | 118 | 63 | 0 | 500 / 500 | 3.1 s | all hold |
| 4 | kill -9 api1 | 88 | 41 | 2,231 | 500 / 500 | 6.5 s | all hold |
| 5 | kill -9 api2 | 96 | 5 | 2,250 | 500 / 500 | 2.9 s | all hold |
| 6 | payment provider frozen 8 s | 93 | 67 | 0 | 500 / 500 | 5.5 s | all hold |
| 7 | kill -9 api1 | 92 | 58 | 2,389 | 500 / 500 | 7.8 s | all hold |
| 8 | kill -9 api2 | 106 | 7 | 2,290 | 500 / 500 | 2.7 s | all hold |
| 9 | payment provider frozen 8 s | 137 | 33 | 0 | 500 / 500 | 3.0 s | all hold |
| 10 | kill -9 api1 | 76 | 50 | 2,216 | 500 / 500 | 6.7 s | all hold |

- **"All hold" means every check in `harness/check.ts` passed**, recomputed from the ledgers and the payment provider:
  - `sold + reserved + available = initial` on all 10,250 (sku, node) rows,
  - no node below safety stock,
  - every charge matches a confirmed order and every confirmed order was charged exactly once.
- **After run 10, with no API calls, reserved stock returned to 0** and no saga was left open.
- **Checkout p99 during a kill** was 18.9 s with the original 15 s lease. It is now 2.7–11.4 s (median 5.6 s) with a 4 s lease renewed every second. The rest of the p99 is clients backing off before retrying on the other replica.

**Same load at retailer scale** (`./harness/scale.sh`, 3,000 shoppers, payment timeouts off). Only the size of the network and catalogue changes:

| | 205 nodes × 50 SKUs (2k stock rows) | 1,020 nodes × 20,000 SKUs (1M stock rows) |
|---|---|---|
| 50 shoppers in flight | 520 req/s · p50 106 ms · p95 357 ms | 511 req/s · p50 113 ms · p95 241 ms |
| 250 shoppers in flight | 717 req/s · p50 523 ms · p95 1.07 s | 473 req/s · p50 744 ms · p95 1.44 s |
| Per-cart stock read | | 0.4 ms (primary-key index scan) |

- **The large catalogue does not slow the engine down.** It also completed about 60% more real checkouts, because nothing sold out.
- **At 250 in flight both sizes queue** on this laptop's 60 database connections. That is the point to add replicas, which share nothing.

**Other checks:**

| Check | Result |
|---|---|
| Last-unit race on two replicas | Exactly one `201`, the other `409 OUT_OF_STOCK` |
| Split-shipment rate, realistic carts (2,000) | Greedy **92.2%** → branch-and-bound **40.8%**, avg shipments 2.61 → 1.42 |
| Split-shipment rate, trap set (2,000) | Greedy **87.5%** → branch-and-bound **0.0%** |
| Live sale under scarcity | 458 parcels instead of 527 for nearest-node shipping (13% fewer, about $552 at $8 a parcel). It costs 1,551 km more in total, because the engine minimises parcels first |
| Allocation solve time | p99 < 0.1 ms; search budget never hit |
| CI on every push | Type checks, 26 tests against Postgres, dashboard build, and a kill -9 chaos run on GitHub's runners |

## API

Every write requires an `Idempotency-Key` header. A replay returns the first call's exact status and body, even while the first call is still running, including from the other replica. The same key with a different body returns `422`.

### `POST /reservations` holds a cart for 5 minutes

```json
{ "lines": [{"sku":"SKU-001","qty":1},{"sku":"SKU-007","qty":2}], "destination": {"x": 420, "y": 610} }
```

| Status | Meaning |
|---|---|
| `201` | Held. Response: `{reservation_id, expires_at, lines:[{sku,node_id,qty}], shipments, total_km}` |
| `409 OUT_OF_STOCK` | Nothing was held |

Expiry needs no API call: a sweeper on each replica returns expired holds.

### `POST /checkout` runs the saga

The body is either `{ "reservation_id": "…" }` or `{ "lines": [...], "destination": {...} }`, which reserves inline.

| Status | Order state | What happened to the stock |
|---|---|---|
| `201` | `CONFIRMED` | Allocated: held units became sold at the held nodes |
| `402` | `PAYMENT_DECLINED` | Hold released, stock back to its prior level |
| `202` | `PAYMENT_UNKNOWN` | Still held; reconciliation is running. Poll `GET /orders/{id}` for the outcome, which is `CONFIRMED` or `PAYMENT_FAILED` |
| `409` | — | Out of stock, or the reservation is no longer held |
| `410` | — | Reservation expired |
| `404` | — | Reservation not found |
| `400` | — | Bad request (for example a `reservation_id` that is not a uuid, or both `reservation_id` and `lines`): do not retry |
| `503` | — | First call still in progress, or a transient failure: retry with the same key (`Retry-After`) |

### Reads

| Endpoint | Returns |
|---|---|
| `GET /orders/{id}` | State, allocations, saga history (which replica did each step) |
| `GET /orders/{id}/allocation` | Why these nodes: chosen nodes and their lines, the greedy plan it beat, the nearest rejected nodes and why (greedy's split, not needed, or units held back as safety stock), whether proven optimal, search steps and time |
| `GET /inventory?sku=` | Stock per node |
| `GET /inventory/summary` | Stock per SKU |
| `GET /inventory/nodes` | Stock per node |
| `GET /stats` | Order and stock counters, and the `PAYMENT_UNKNOWN` backlog (count and oldest age) |
| `GET /stats/savings` | Parcels, km and estimated shipping cost saved against nearest-node shipping, over confirmed orders (parcel cost from `PARCEL_COST_MINOR`, default $8) |
| `GET /invariants` | In-app check of the stock equation |
| `GET /health` | Liveness |

## Layout

```
app/                  the engine (TypeScript, Fastify, node-postgres)
  src/allocation/     branch-and-bound allocator + greedy baseline (pure, no I/O)
  src/inventory/      plan from snapshot → guarded row updates → re-plan on lost race
  src/app.ts          HTTP app: routes + error mapping (built without listening, for tests)
  src/checkout/       persisted saga, per-claim lease fencing, compensation
  src/payment/        provider client: charge (idempotent on order id), reconcile (cancel-or-confirm)
  src/workers.ts      expiry sweeper + saga recovery/reconciler (run on every replica)
  src/idempotency.ts  key claim in the same transaction as the work
  test/               hard-core tests against a real Postgres (engine, allocator, HTTP, savings)
harness/              everything the rules ask to keep apart from the app
  src/seed.ts         data generator (deterministic)
  src/mock-payment.ts mock provider: 15% decline, 5% timeout with an unknown result
  src/load.ts         load script with idempotent client retries + replay check
  src/check.ts        independent invariant checker (reads DB + payment ledger)
  src/alloc-bench.ts  allocation benchmark vs greedy
  chaos.sh            the full definition-of-done run with kill -9
dashboard/            React dashboard, served by nginx with the load balancer
nginx/                load balancer config
docs/DESIGN.md        design document
```

Running locally without Docker for the code:

```bash
docker compose up -d postgres payment
cd app && npm i && npm test && npm run dev
```

## Known limits

- **Postgres is a single point of failure.** Both replicas are stateless, but if the database goes down the API returns `503` until it is back.
- **A `202 PAYMENT_UNKNOWN` replay returns the original `202`,** by the idempotency contract. Callers learn the final outcome from `GET /orders/{id}`.
- **Plans are fixed at reserve time.** The node plan is chosen when the hold is taken and is not re-optimised at checkout. This is a trade-off for "money is never taken for stock we cannot ship" (see the design doc §4).
- **Reconciliation relies on the provider's cancel-by-key** (tombstone) to fence late charges. A provider without such an API would need a refund path, which is not built.
- **Reconcile cancels on its first try** (about 1 s after the timeout). A charge that was only slow is cancelled and the sale is lost; the engine trades that for a fast, definite answer that frees the stock.
- **`PAYMENT_UNKNOWN` has no automatic deadline.** If the provider stays unreachable, the stock stays held (releasing it without an answer could sell units that were paid for). The backlog is in `GET /stats` and each replica logs a warning once the oldest is more than 120 s old.
- **Hot rows.** A SKU's stock sits only at the nodes that hold it: 8.5 nodes on average in the seed, 2 at least. A SKU stocked at one node is one hot row, and there is no sharding of it.
- **Very large carts are not always solved optimally.** The search stops after 25 ms with its best plan (`optimal: false` in the explanation), and that plan can depend on machine speed. Carts of up to 50 lines on the seeded network solve in about 1 ms, well inside the budget.
- **Idempotency keys are kept forever.** A real deployment would expire them after a retention window (for example 24 h).
- **Distance is straight-line km on a grid,** not road distance or carrier cost.
- **No auth, tax or multi-currency.**

## With another week

1. **Query before cancel:** on a timeout, first ask the provider for the charge's status and give a slow charge a short grace period, then cancel; this keeps sales that were only slow.
2. **Hot-SKU sharding:** split a hot `(sku, node)` row into N sub-counters with a rebalancer, and measure throughput against the current design under a single-SKU flash sale.
3. **Re-optimise at checkout:** move the hold to a better plan inside the same transaction when one exists.
4. **Outbox for order events:** emit `OrderConfirmed` through a transactional outbox, so warehouses learn about allocations exactly once.
5. **Postgres high availability:** a synchronous replica, and a chaos test that fails over the primary mid-run.
6. **Carrier-cost objective:** replace km with a carrier rate table and SLA, keeping the same branch-and-bound.
7. **Metrics:** Prometheus metrics (saga state durations, reconcile attempts, re-plan rate), with the `PAYMENT_UNKNOWN` age warning wired to an alert.
