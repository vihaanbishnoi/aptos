# P1 — Omnichannel inventory reservation & allocation: design

## 1. The hard core (named before any code)

| # | Hard problem | Decision in one line |
|---|---|---|
| H1 | Zero oversell across 2 replicas, no global lock | Every unit change is a **conditional row update on one `(sku, node)` row**, guarded by a DB `CHECK` constraint. Contention is per row, never per table. |
| H2 | Payment timeout is neither success nor failure | An explicit `PAYMENT_UNKNOWN` saga state. Stock stays held. A reconciler **queries the provider by idempotency key** until it gets a definite answer. |
| H3 | Allocation is set cover; greedy splits shipments | **Branch-and-bound** over nodes: minimise (shipments, total km) lexicographically, with a hard node-expansion budget. Greedy is the fallback and the baseline. |
| H4 | Saga recovery after `kill -9` | Saga state lives in `orders` (write-ahead, before each side effect) with a **lease**. A recovery worker on *every* replica claims expired leases (`FOR UPDATE SKIP LOCKED`) and resumes from the persisted state. |

## 2. Components

```
                 ┌──────────── nginx :8080 (round robin, dashboard static) ───────────┐
 harness/load ──▶│                                                                    │
 dashboard    ──▶└──────────────┬─────────────────────────────┬───────────────────────┘
                                ▼                             ▼
                  api-1 (Node/Fastify)              api-2 (Node/Fastify)        identical, stateless
                  ├ HTTP handlers                   ├ HTTP handlers
                  ├ saga runner                     ├ saga runner
                  └ workers: expiry sweeper,        └ workers (same; coordination is
                    saga recovery, reconciler          only via row locks + leases)
                                │                             │
                                └──────────► Postgres 16 ◄────┘   the single source of truth
                                                   ▲
                 harness/mock-payment  ◄── charge / query by key (15% decline, 5% timeout)
                 harness/check  ──────────► reads DB + payment ledger, verifies invariants
```

The replicas share nothing in memory. All coordination happens in Postgres: row locks, unique keys and leases. Killing either replica loses no state.

## 3. Data model (Postgres)

- `nodes(id, kind, x_km, y_km)`: 5 warehouses and 200 stores on a km grid. Distance is Euclidean to the order's destination.
- `stock(sku, node_id, initial, reserved, sold, safety)`, with `CHECK (reserved >= 0 AND sold >= 0 AND reserved + sold <= initial - safety)`.
  - `available = initial - reserved - sold`, so `sold + reserved + available = initial` holds by construction.
  - Online sellable is `available - safety`.
  - The constraint makes oversell *and* dipping into safety stock impossible, even if the application has a bug.
- `reservations(id, status HELD|CHECKOUT|CONSUMED|RELEASED|EXPIRED, expires_at)` and `reservation_lines(reservation_id, sku, node_id, qty)`.
  - A hold is placed **at the node level**. The optimizer picks the nodes when the hold is taken.
- `orders(id, reservation_id, idem_key, state, amount, lease_owner, lease_until, attempts, history jsonb)`: the persisted saga.
- `allocations(order_id, sku, node_id, qty)` and `allocation_explanations(order_id, plan jsonb)`.
- `idempotency(key, route, request_hash, state IN_PROGRESS|DONE, status_code, body)`.

## 4. Consistency model

- **Strong consistency for stock** using single-row atomic updates in Postgres (READ COMMITTED).
  - A reserve is one transaction: `UPDATE stock SET reserved = reserved + q WHERE sku=$1 AND node_id=$2 AND initial-reserved-sold-safety >= q`. If it touches 0 rows, the node lost a race.
  - Multi-line orders lock rows in `(sku, node)` order, so they cannot deadlock.
  - The *plan* is computed from a snapshot that may be stale. Correctness never depends on it, because the guarded update decides. A stale plan only causes a re-plan (up to 3 tries), then `409 OUT_OF_STOCK`.
- **Why hold at node level, not as a SKU-wide pool:** once money is taken, the stock is already pinned to concrete nodes. Allocation after payment can therefore never fail, and no refund path is needed. The cost is that a plan made at reserve time can be slightly worse than one made at checkout. We accept that.
- **The saga is eventually consistent but always terminates.** Each state transition is a single-row update conditioned on the expected previous state (compare-and-set). The state is persisted *before* the side effect it guards.
- **Idempotency:**
  - **Reservations:** the key row is inserted in the *same transaction* as the work. A concurrent replay blocks on the unique index until the first call commits, then reads the stored response. A `kill -9` rolls everything back together.
  - **Checkout:** the key and the order row are created atomically. A replay waits until the saga writes its response snapshot, or until recovery completes the saga, and returns that same snapshot.

## 5. Checkout saga

```
CREATED ─confirm reservation─▶ RESERVATION_CONFIRMED ─▶ PAYMENT_PENDING ─charge─┬─ok──────▶ PAID ─allocate─▶ CONFIRMED (201)
   │ hold expired/missing                                                      ├─declined▶ PAYMENT_DECLINED (402) + release
   └────────▶ FAILED_EXPIRED (410)                                             └─timeout─▶ PAYMENT_UNKNOWN (202) ─reconcile─┬─charged────▶ PAID ▶ …
                                                                                                                            └─not charged▶ PAYMENT_FAILED + release
```

| Step | Undo if a later step fails |
|---|---|
| Confirm reservation (`HELD → CHECKOUT`, which stops it expiring) | Release the hold |
| Charge (same idempotency key = order id) | Nothing to undo: a decline means nothing was charged |
| Allocate (`reserved → sold` at the held nodes) | Cannot fail, because the stock is already pinned |

## 6. Failure modes and how each is handled

| Failure | Handling |
|---|---|
| Two shoppers, last unit, two replicas | Both conditional updates hit the same row. Postgres serialises them, one updates 1 row, the other 0 → `409`. |
| Cart abandoned | The sweeper on each replica runs every 1 s and releases `HELD` reservations past `expires_at` (DB clock). It uses `SKIP LOCKED`, so the two replicas never double-release. |
| Payment declined | Release the hold → `PAYMENT_DECLINED`. Stock returns to its exact prior level. |
| Payment timeout | `PAYMENT_UNKNOWN`. Stock stays held, and the hold is not subject to expiry. The reconciler calls `GET /charges/{orderId}`: charged → continue to allocate, declined or not found → release and fail. The provider charge is idempotent on the order id, so a retry can never double charge. |
| `kill -9` mid-checkout | The lease (15 s) expires. Any replica's recovery loop claims the order and resumes from its persisted state, re-querying payment if the state is `PAYMENT_PENDING`. |
| `kill -9` mid-reservation | The single transaction rolls back. Nothing is leaked. |
| Replay while the first call is running | Reservations block on the unique index. Checkout polls the stored response, up to 30 s. |
| Same key, different body | `422 IDEMPOTENCY_KEY_REUSED`. |
| Postgres down | The API returns `503`. Postgres is the single point of failure; this is deliberate (see §8). |

## 7. Allocation (H3)

- **Goal:** cover every line from nodes with `sellable >= 0`, minimising `(number of distinct nodes, Σ distance of nodes used)`.
- **Search:** depth-first branch-and-bound.
  - Branch on the uncovered line with the fewest candidate nodes.
  - Try candidates in order of most remaining lines covered, then nearest.
  - Prune when `nodes_used > best_nodes`, or when equal and `km_so_far >= best_km`.
  - Lower bound: `nodes_used + 1` while any line is uncovered.
- **Cost bound:** at most `ALLOC_MAX_EXPANSIONS` (default 20 000) search nodes. Measured on the seeded network: p99 under 0.1 ms, and the budget was never hit in 4,000 orders. Few nodes stock any given scarce SKU, so the branching factor is small.
  - If the budget runs out, return the best plan found so far, marked `optimal: false`.
  - The search is seeded with the greedy plan, so it is never worse than greedy.
- **Measured in the live system, not only in a benchmark:** both plans are stored on the reservation, so `GET /stats/savings` sums parcels and km saved over confirmed orders. Under flash-sale scarcity the gain is smaller than in the benchmark (13% fewer parcels in the chaos run), because sold-out nodes leave fewer ways to combine lines. It also costs km, which is the trade-off of putting parcels first.
- **Explanations:** every decision is stored. `GET /orders/{id}/allocation` explains *why this node*: lines covered, distance, the greedy plan it beat, and nodes rejected for safety stock.

## 8. Deliberately left out (and the remaining risk)

- **No real refunds.** They are not needed by the design (§4). If a provider ever charged after we declared `PAYMENT_FAILED`, it would need manual reconciliation, which the checker reports.
- **Single Postgres, no HA.** A real deployment would use a managed primary with a synchronous replica.
- **No SKU-level sharding of hot rows.** Stock is already split by node (205 rows per SKU), which spreads the flash-sale contention.
- **No auth, multi-currency or tax.**
- **A plan chosen at reserve time is not re-optimised at checkout.**
