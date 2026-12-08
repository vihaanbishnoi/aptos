# P1 — Omnichannel inventory reservation & allocation

[![CI](https://github.com/vihaanbishnoi/aptos/actions/workflows/ci.yml/badge.svg)](https://github.com/vihaanbishnoi/aptos/actions/workflows/ci.yml) Every push runs the type checks, the 58 tests against Postgres, the allocator against a brute-force oracle, the kill -9 chaos run and the checker's self-test.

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
# 1. Hard-core test suite (concurrency, money, ordering, crash recovery, HTTP, savings,
#    adversarial races and outages, allocation through the database): 58 tests
docker compose run --build --rm tests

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

# 6. Try to break it (see "Adversarial testing" below)
./harness/crash-points.sh                                            # kill -9 at every saga transition
docker compose run --rm harness npx tsx src/check-selftest.ts        # the checker catches 10 kinds of corruption
docker compose run --rm harness npx tsx src/alloc-oracle.ts          # allocator vs brute force, 8,000+ carts
./harness/hot-sku.sh                                                 # 90% of shoppers want one SKU

# Pieces on their own
docker compose run --rm harness npx tsx src/load.ts --n 5000
docker compose run --rm harness npx tsx src/check.ts            # invariants now
docker compose run --rm harness npx tsx src/check.ts --wait 380 # wait until quiescent, then check
```

### Results on this machine (MacBook, Docker Desktop)

Run on the final app code (`app/` unchanged since `4ac88b2`): the recovery-time and 5,000-in-flight runs, the scale table, the crash-point table, the live-sale savings row and the last hot-SKU column. Taken from earlier commits, which are in the history: the ten-run table (`fb4b97e`, before the allocator's one-pass setup), the 18.9 s figure and the first three hot-SKU columns. Absolute speed varies a lot between batches on this laptop, so compare figures within one table.

**Ten chaos runs in a row** (`./harness/chaos-repeat.sh`, 5,000 shoppers each, 250 in flight):

| Run | What failed | Checkouts in flight | Finished by the other replica | Client retries | Replays identical | Checkout p99 | Invariants |
|---|---|---|---|---|---|---|---|
| 1 | kill -9 api1 | 99 | 57 | 3,690 | 500 / 500 | 6.7 s | all hold |
| 2 | kill -9 api2 | 78 | 32 | 3,793 | 500 / 500 | 2.6 s | all hold |
| 3 | payment provider frozen 8 s | 111 | 63 | 0 | 500 / 500 | 2.4 s | all hold |
| 4 | kill -9 api1 | 63 | 16 | 2,807 | 500 / 500 | 2.0 s | all hold |
| 5 | kill -9 api2 | 31 | 9 | 4,095 | 500 / 500 | 1.8 s | all hold |
| 6 | payment provider frozen 8 s | 95 | 46 | 0 | 500 / 500 | 2.7 s | all hold |
| 7 | kill -9 api1 | 95 | 48 | 3,990 | 500 / 500 | 6.1 s | all hold |
| 8 | kill -9 api2 | 119 | 24 | 4,161 | 500 / 500 | 5.5 s | all hold |
| 9 | payment provider frozen 8 s | 105 | 38 | 0 | 500 / 500 | 2.5 s | all hold |
| 10 | kill -9 api1 | 69 | 43 | 3,121 | 500 / 500 | 2.9 s | all hold |

- **"All hold" means every check in `harness/check.ts` passed**, recomputed from the ledgers and the payment provider:
  - `sold + reserved + available = initial` on all 10,250 (sku, node) rows,
  - no node below safety stock,
  - every charge matches a confirmed order and every confirmed order was charged exactly once,
  - every stored response matches its order, and every "why this node" statement is true of its hold.
  - The checker is itself tested: `check-selftest.ts` corrupts the records 10 ways and requires it to catch each.
- **After run 10, with no API calls, reserved stock returned to 0** and no saga was left open.
- **Checkout p99 during a kill** was 18.9 s with the original 15 s lease. It is now 1.8–6.7 s (median 2.9 s over the seven kill runs above) with a 4 s lease renewed every second, and with stock rows written last. The rest of the p99 is clients backing off before retrying on the other replica.
- **Recovery time.** `check.ts` splits sagas that changed replica into those taken over after their first replica stopped mid-saga (left in any state but `PAYMENT_UNKNOWN`) and those a reconciler picked up from `PAYMENT_UNKNOWN`, which any replica may do. For takeovers it reports the time from the first replica's last step to the other's first. Final code, one `./harness/chaos.sh` run (kill with 121 checkouts in flight): 28 takeovers, 4.2–7.4 s (median 5.0 s), about the 4 s lease plus the 1 s recovery loop. The same run: 765 req/s, checkout p50 207 ms, p95 429 ms, p99 1.86 s, 0 requests unanswered, 500 / 500 replays identical, all invariants held, before and after every hold expired.
- **All 5,000 checkouts in flight at once** (`CONCURRENCY=5000 ./harness/chaos.sh`, final code). It slows down rather than breaks:
  - every invariant held, before and after every hold expired; 0 requests unanswered; 500 / 500 replays identical;
  - 489 req/s, checkout p50 2.4 s, p95 4.7 s, p99 14.3 s;
  - 84 takeovers at 4.3–12.6 s (median 9.3 s), plus 1 reconciler pickup. The extra delay is most likely queueing for the 60 database connections; it was not profiled.

**Same load at retailer scale** (`./harness/scale.sh`, 3,000 shoppers, payment timeouts off). Only the size of the network and catalogue changes:

| | 205 nodes × 50 SKUs (2,079 stock rows) | 1,020 nodes × 20,000 SKUs (1,000,141 stock rows) |
|---|---|---|
| 50 shoppers in flight | 1,420 req/s · p50 36 ms · p95 93 ms · 1,450 confirmed | 654 req/s · p50 73 ms · p95 183 ms · 2,554 confirmed |
| 250 shoppers in flight | 1,302 req/s · p50 243 ms · p95 579 ms · 1,461 confirmed | 713 req/s · p50 471 ms · p95 867 ms · 2,564 confirmed |
| Per-cart stock read | | 0.43 ms (primary-key index scan; `scale.sh` prints the `EXPLAIN ANALYZE`) |

- **Compare confirmed checkouts, not raw req/s.** On the small network stock runs out, and 43% of checkouts end in a cheap `409`, which flatters its req/s and latency. The large network (1,000,141 rows instead of 2,079) costs more per checkout, by an amount these runs only bracket. Confirmed checkouts per second of run put it 19% slower at 50 in flight (308 vs 382) and 5% slower at 250 (337 vs 356); that understates the gap, because the small run's time includes its `409`s. The p50 ratio (about 2× at both levels) overstates it, because the small run's p50 includes them too. The large network also completed 76% more real checkouts, because nothing sold out.
- **At 250 in flight both sizes queue** on this laptop's 60 database connections: p50 latency rises 6–7× while throughput stays flat. That is the point to add replicas, which share nothing.

**Other checks:**

| Check | Result |
|---|---|
| Last-unit race on two replicas | Exactly one `201`, the other `409 OUT_OF_STOCK` |
| Split-shipment rate, realistic carts (2,000) | Greedy **92.2%** → branch-and-bound **40.8%**, avg shipments 2.61 → 1.42 |
| Split-shipment rate, trap set (2,000) | Greedy **87.5%** → branch-and-bound **0.0%** |
| Live sale under scarcity (`GET /stats/savings` after the final-code crash-point run) | 380 parcels instead of 442 for nearest-node shipping (14% fewer, $496 at $8 a parcel). It costs 2,322 km more in total, because the engine minimises parcels first |
| Allocation solve time | 2–4 line carts p99 0.08 ms; 20–50 line carts p50 1.5 ms, capped at 25 ms (see below) |
| CI on every push | Type checks, 58 tests against Postgres, the allocator oracle, dashboard build, a kill -9 chaos run and the checker self-test on GitHub's runners |

### Adversarial testing

The aim was to make it fail. What it found was fixed, and each fix has a test that fails without it.

**What was found and fixed:**

| Found | How | Fix |
|---|---|---|
| The crash harness passed without ever crashing: in the container node is PID 1, and the kernel drops a SIGKILL that init sends itself | The first run reported 0 kills at every point | Faults exit on the spot (exit 137, no handlers); a point that never fires now fails the run |
| Under contention near sell-out, 13 of 300 shoppers were told "sold out" while units were left (4 lost races, then `409`) | `hot-sku.sh` scarce run, then a test | The last attempt plans on rows read `FOR UPDATE` in the global lock order, so it cannot lose |
| The "why this node" API made false claims: "not needed" for nodes with nothing sellable, "greedy would split" when greedy did not ship more parcels, "not needed for min shipments" after the search was cut short | Brute-force oracle checking every statement | Each reason is now a checked fact; the live checker verifies every one on every hold |
| The greedy baseline counted a SKU named twice in a cart twice (it could plan more units than exist) | Oracle | Lines are merged first, so the baseline is fair |
| A 50-line cart cut short by the time budget could end worse than a plain set-cover greedy, and overran the 25 ms budget (131 ms; 40 ms of setup on CI's cold runner) | Oracle; profiling; CI | The search starts from the better of two greedy plans; the clock is read every step; setup walks only the SKUs each node holds (10 → 2.9 ms) |
| A hot row stayed locked across the hold's inserts and the stored response | Lock-wait sampling under skew | Stock rows are written last in every transaction (below) |

**kill -9 at every saga transition** (`./harness/crash-points.sh`, 1,500 checkouts per point, api1 exits on the spot at the named point):

| Crash point | Times api1 died there | Checkouts fired | Unanswered | Replays identical | Invariants right after |
|---|---|---|---|---|---|
| `hold_uncommitted` | 3 | 1500 | 0 | 300 / 300 | all hold |
| `order_created` | 2 | 1500 | 0 | 300 / 300 | all hold |
| `before_charge` | 5 | 1500 | 0 | 300 / 300 | all hold |
| `after_charge` | 6 | 1500 | 0 | 300 / 300 | all hold |
| `after_unknown` | 2 | 1500 | 0 | 300 / 300 | all hold |
| `after_paid` | 3 | 1500 | 0 | 300 / 300 | all hold |
| `release_uncommitted` | 2 | 1500 | 0 | 300 / 300 | all hold |

- **Points:**
  - `hold_uncommitted`: inside the hold's transaction.
  - `order_created`: the order row committed, the saga not started.
  - `before_charge`: `PAYMENT_PENDING` saved, charge not sent.
  - `after_charge`: the provider answered, the answer not saved.
  - `after_unknown`: `PAYMENT_UNKNOWN` saved, lease still held.
  - `after_paid`: `PAID` saved, not yet allocated.
  - `release_uncommitted`: inside a decline, failure or expiry release.
- **After the last point, every hold expired:** reserved stock returned to 0, no saga was open and no charge was still in flight at the provider.

**Allocator vs a brute-force oracle** (`harness/src/alloc-oracle.ts`, plus 2 tests through the database). The oracle recomputes sellable units from the raw shelf and safety rows and enumerates node subsets by size, so its first feasible size is the minimum. Greedy gets the very same candidate objects.

| Carts | Optimal (= brute force) | Avg shipments: greedy → set-cover greedy → engine | Split rate: greedy → engine | Total km vs greedy | Solve p50 / p95 / p99 |
|---|---|---|---|---|---|
| 3,000 random small networks (quantity splits, safety stock, repeated SKUs) | 100% of 1,861 feasible | 2.20 → 1.86 → 1.85 | 65% → 59% | −12% | 0.003 / 0.020 / 0.054 ms |
| 1,000 with equal distances (tie-breaks) | 100%, same node ids | 1.96 → 1.59 → 1.59 | 59% → 46% | −8% | 0.005 / 0.018 / 0.054 ms |
| 1,000 traps (nearest node per line splits) | 100% | 3.49 → 1.31 → 1.31 | 100% → 28% | **+155%** (one far hub instead of several near stores) | 0.005 / 0.011 / 0.043 ms |
| 3,000 realistic carts on the seeded network | 100% of 2,993 | 2.62 → 1.67 → 1.65 | 93% → 55% | −7% | 0.013 / 0.037 / 0.080 ms |
| 60 carts of 20–50 lines on the seeded network | too big to enumerate (2 checked) | 15.9 → 6.4 → 6.3 | 100% → 100% | −43% | 1.5 / 25.0 / 25.0 ms |

- **Every plan** was re-checked: exact quantities, never above sellable (safety stock respected), never worse than either greedy. "Optimal" was never claimed falsely, and every explanation statement held.
- **Fallback frequency:** the 25 ms budget stopped the search on 0% of small carts and 12.5% of the 20–50-line carts (it returns its best plan with `optimal: false`). With the step budget cut to 1, 8, 64 or 512 steps on hard instances, the plan was still optimal 83%, 87%, 98% and 100% of the time, because the search starts from the better greedy plan.
- **Concurrent stock changes:** 160 shoppers on two pools re-planned after lost races; every `allocate()` call, re-plans included, was optimal for its own snapshot, and every hold's explanation matched its lines.

**Hot SKU** (`./harness/hot-sku.sh`: 3,000 requests, 64 shoppers, 90% of carts want one SKU stocked at one node; fresh seed per run, payment pinned to "charged", median [min–max] of 5 interleaved runs):

| | Before | Stock rows written last | + locked last attempt | Final code, later batch |
|---|---|---|---|---|
| Holds, 90% on one hot row | 323 req/s [216–372] · p95 915 ms · p99 2.24 s · 49.6 waiting on the row | **525 req/s** [383–1,174] · p95 496 ms · p99 1.26 s · 45.0 | **460 req/s** [263–497] · p95 598 ms · p99 1.82 s · 44.2 | 1,250 req/s [1,005–1,507] · p95 210 ms · p99 451 ms · 43.4 |
| Holds, no hot SKU (control) | 593 req/s [265–680] · p99 0.33 s · 1.1 | 733 req/s [641–1,306] · p99 0.25 s · 0.2 | | 1,941 req/s [1,602–2,082] · p99 135 ms · 0.2 |
| Holds, hot SKU at 8 nodes | 520 req/s · p99 1.28 s · 39.1 | 607 req/s · p99 0.42 s · 19.2 | | |
| Checkouts, 90% on one hot row | 153 req/s [97–193] · p99 4.03 s · 49.8 | 208 req/s [166–447] · p99 2.55 s · 43.5 | 168 req/s [105–226] · p99 3.27 s · 43.5 | 456 req/s [300–589] · p99 1.33 s · 43.7 |
| Scarce: hot SKU at 4 nodes, demand 3× the stock | 647 req/s · **false "sold out": 0–2 a run** | 589 req/s · 0–1 a run | 781 req/s · **0 in every run** | 2,110 req/s · **0 in every run** |

- **Compare within a column's batch, not across batches.** The last column is the final code measured in a later batch (`LABEL=final R=5`, configs `hold:0.9:1:0 hold:0.9:4:900 checkout:0.9:1:0 hold:0:1:0`). Its no-hot control rose 2.6× as well, and the scale run's 50-in-flight figure rose similarly (520 → 1,420 req/s), so the rise is not specific to the hold path and its absolute numbers are not an improvement over the earlier columns. Its cause (machine state, a fresh no-cache stack, or the allocator change in between) was not isolated. Against its own control, hot-row holds ran at 64% of the no-hot rate, against 54% before the change.
- **What it shows, without overstating it.** Holds on the hot row got 42–63% faster and p95 fell by a third to a half, in two separate batches. Checkouts improved 10–36%, within this laptop's run-to-run noise, so that is not shown. Part of the gain is fewer round trips, which also helped the control. No transaction was rolled back and no deadlock occurred in any run.
- **Per-SKU queueing was not built.** It cannot raise a row's ceiling (one holder at a time, held until commit); it would only keep the waiting requests from holding database connections. The 8-node run bounds what spreading the row can give. Sub-counters stay on the list below.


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
| `GET /orders/{id}/allocation` | Why these nodes: chosen nodes and their lines, the greedy plan it beat, the nearest rejected nodes and why (greedy would ship more parcels, or as many but farther; only safety stock could fill the line; nothing sellable; not needed for the proven minimum; or not in the best plan found when the search was cut short), whether proven optimal, search steps and time |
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
  src/faults.ts       crash points for the harness (off unless CRASH_POINTS is set)
  src/idempotency.ts  key claim in the same transaction as the work
  test/               hard-core tests against a real Postgres (engine, adversarial, allocator, allocation
                      through the database, HTTP, savings)
harness/              everything the rules ask to keep apart from the app
  src/seed.ts         data generator (deterministic)
  src/mock-payment.ts mock provider: 15% decline, 5% timeout with an unknown result
  src/load.ts         load script with idempotent client retries + replay check
  src/check.ts        independent invariant checker (reads DB + payment ledger)
  src/alloc-bench.ts  allocation benchmark vs greedy
  src/alloc-oracle.ts allocator vs a brute-force oracle, explanations checked statement by statement
  src/check-selftest.ts corrupts records one at a time and requires check.ts to catch each
  src/hot-sku.ts      skewed-load benchmark with lock-wait sampling (driven by hot-sku.sh)
  chaos.sh            the full definition-of-done run with kill -9
  chaos-repeat.sh     ten chaos runs in rotation, then the quiescent check
  crash-points.sh     kill -9 at every saga transition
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
- **Hot rows.** A SKU stocked at one node is one row, and every hold of it waits for that row's lock. Writing stock rows last shortened the wait, but under the 90% skew 44 of 60 connections still wait on the row; what is left is mostly the commit itself. Stocking the SKU at 8 nodes halves the waiters but does not remove them, because the allocator sends most carts to the same best-placed nodes. Sub-counters per row are the next step (below).
- **Very large carts are not always solved optimally.** The search stops after 25 ms with its best plan (`optimal: false` in the explanation), and that plan can depend on machine speed. On the seeded network that happened to 12.5% of 20–50-line carts with 1–2 units a line; those plans are still never worse than either greedy plan, and the explanation says the search was cut short.
- **The first request through nginx after a kill can get a `504`.** nginx re-resolves the dead container within about 5 s; until then a new connection to it can time out (1 s) instead of being refused, and the retry on the other replica can miss nginx's own deadline. A client that retries with the same idempotency key loses nothing and doubles nothing. The load harness calls the replicas directly, so its runs do not exercise this path; the dashboard does.
- **Idempotency keys are kept forever.** A real deployment would expire them after a retention window (for example 24 h).
- **Distance is straight-line km on a grid,** not road distance or carrier cost.
- **No auth, tax or multi-currency.**

## With another week

1. **Query before cancel:** on a timeout, first ask the provider for the charge's status and give a slow charge a short grace period, then cancel; this keeps sales that were only slow.
2. **Hot-SKU sub-counters:** split a hot `(sku, node)` row into N sub-rows (the allocator still sees one node), with lines remembering their sub-row and a rebalancer for fragmentation. `hot-sku.sh` is the benchmark it has to beat. Not built now: it rewrites the code the no-oversell invariant rests on, for a gain the single-row measurements bound but do not prove.
3. **Re-optimise at checkout:** move the hold to a better plan inside the same transaction when one exists.
4. **Outbox for order events:** emit `OrderConfirmed` through a transactional outbox, so warehouses learn about allocations exactly once.
5. **Postgres high availability:** a synchronous replica, and a chaos test that fails over the primary mid-run.
6. **Carrier-cost objective:** replace km with a carrier rate table and SLA, keeping the same branch-and-bound.
7. **Metrics:** Prometheus metrics (saga state durations, reconcile attempts, re-plan rate), with the `PAYMENT_UNKNOWN` age warning wired to an alert.
