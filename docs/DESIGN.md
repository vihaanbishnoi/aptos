# P1 — Inventory reservation and allocation: design

## 1. The hard core, and the decision for each

| # | Hard problem | Decision |
|---|---|---|
| H1 | Zero oversell on 2 replicas, no global lock | Every unit moves through a **conditional update of one `(sku, node)` row**, backed by a `CHECK` constraint. Contention is per row, never per table. |
| H2 | A payment timeout is neither success nor failure | An explicit **`PAYMENT_UNKNOWN`** state; stock stays held. A reconciler **cancels by key**: "already charged" (continue) or "cancelled" (release; the key can never be charged later). |
| H3 | Allocation is set cover; greedy splits shipments | **Branch-and-bound** minimising (shipments, km), seeded with the better of two greedy plans, bounded by 20,000 steps **and** 25 ms. |
| H4 | Saga recovery after `kill -9` | The saga is the `orders` row, written **before** each side effect, under a **lease with a per-claim token**. Every replica's recovery loop claims lapsed leases and resumes. |

## 2. Components

```
 dashboard ─▶ nginx :8080 (round robin, 1 s failover) ─┐
 harness/load ──────────────────▶ api1 ◀───────────────┴─▶ api2
                                   └──▶ Postgres 16 ◀───────┘
 api1, api2 ─ charge / cancel by key ─▶ harness/mock-payment (15% decline, 5% timeout)
 harness/check ─▶ Postgres + the provider's ledger: recomputes every invariant
```

api1/api2: identical, stateless Node/Fastify (handlers, saga driver, expiry sweeper, recovery loop). All shared state is in Postgres: row locks, unique keys, leases.

## 3. Data model

- `stock(sku, node_id, initial, safety, reserved, sold)`, `CHECK (reserved >= 0 AND sold >= 0 AND reserved + sold <= initial - safety)`. `available = initial - reserved - sold`, so `sold + reserved + available = initial` by construction.
- `reservations(id, status HELD|CHECKOUT|CONSUMED|RELEASED|EXPIRED, expires_at, plan jsonb)` + `reservation_lines(reservation_id, sku, node_id, qty)`. **Holds are per node**: the allocation is decided when the hold is taken; `plan` keeps the chosen plan, the greedy plan and the reasons.
- `orders(id, reservation_id UNIQUE, idem_key UNIQUE, state, lease_owner, lease_token, lease_until, attempts, history)` is the saga; `allocations(order_id, sku, node_id, qty)`; `idempotency(route, key, request_hash, state, status_code, body)`.

## 4. Consistency model

- **Stock is strongly consistent, at READ COMMITTED.** The allocator plans on a snapshot, then each line is taken with `UPDATE stock SET reserved = reserved + q WHERE sku=$1 AND node_id=$2 AND initial-reserved-sold-safety >= q`. Zero rows means a lost race: re-plan from a savepoint; the 4th attempt plans on rows read `FOR UPDATE`, so a `409` always means sold out. Rows lock in `(sku, node)` order (no deadlocks), and are written **last**, so a hot row is locked only until commit.
- **Why hold at node level:** stock is pinned before money is taken, so allocation after payment cannot fail and needs no refund path. Cost: the plan is not re-optimised at checkout.
- **The saga is eventually consistent and always terminates.** Each transition is a compare-and-set on `(state, lease_token)`. A replica renews its 4 s lease every second while it drives an order; a recovery claim writes a new token, so a stalled driver, even on the same replica, can no longer write.
- **Idempotency.** A reservation's key commits in the hold's transaction, so a concurrent duplicate blocks on the unique index, then replays. A checkout's key commits with the order row; a duplicate waits (up to 30 s) for the response stored once by whichever replica finishes the saga.

## 5. Checkout saga

```
hold expired? -> 410, no order
RESERVATION_CONFIRMED -> PAYMENT_PENDING, charge:
  ok       -> PAID -> CONFIRMED (201)
  declined -> PAYMENT_DECLINED (402) + release
  timeout  -> PAYMENT_UNKNOWN (202), cancel by key:  charged   -> PAID -> CONFIRMED
                                                     cancelled -> PAYMENT_FAILED + release
```

Undo: confirming the hold (`HELD → CHECKOUT`, which stops expiry) is undone by releasing it; a decline charged nothing; allocation (`reserved → sold` at the held nodes) cannot fail.

## 6. Failure modes

| Failure | Handling |
|---|---|
| Last unit, two replicas | Both updates hit one row; Postgres serialises them: one `201`, one `409`. |
| Cart abandoned | Each replica's sweeper (1 s) releases `HELD` holds past `expires_at` on the DB clock, under `SKIP LOCKED`. |
| Payment declined | Release the hold, `PAYMENT_DECLINED`; stock returns to its prior level. |
| Payment timeout or provider hang | `PAYMENT_UNKNOWN`, stock held. Reconcile cancels by key about 1 s later, with backoff while the provider is unreachable. **Trade-off:** a slow but healthy charge is cancelled and the sale lost, for a fast, definite answer. **No deadline:** releasing without an answer could sell paid-for units, so the backlog's age is in `/stats` and alerts after 120 s. |
| `kill -9` mid-checkout | Renewals stop; about 5 s later (measured 4.3–5.2 s) another replica (or the restarted one) claims it with a new token and resumes. A re-sent charge is safe: idempotent on the order id. |
| `kill -9` mid-reservation | One transaction: it rolls back, nothing leaks. |
| Huge cart | The allocator stops at 25 ms, so it cannot stall the event loop that renews leases. |

## 7. Allocation

- **Objective:** fewest nodes, then least total km, then node ids; only units above safety stock count. **Search:** depth-first; branch on the uncovered line with the fewest candidate nodes, most-covering nodes first; prune a branch that needs more nodes than the best plan, or as many with more km. The better of nearest-per-line and set-cover greedy seeds the bound.
- **Cost:** ≤ 20,000 steps or 25 ms. 2–4 line carts p99 0.08 ms; 20–50 lines p50 1.5 ms, 12.5% stop at the budget (`optimal: false`). Candidate read: a primary-key range scan (0.43 ms on 1M rows).
- **Checked** against brute force on 8,000+ carts: optimal whenever the search finishes, every explanation true. Split shipments 92% → 41% (realistic carts), 88% → 0% (traps); live: 11–13% fewer parcels, more km.

## 8. Assumptions, what is left out, and the remaining risk

- **Assumed:** one Postgres primary, whose clock times expiry and leases (replica skew is harmless); a provider idempotent on the order id that cancels by key; clients retry with the same key; 5 min holds.
- **Hot-SKU sub-counters:** with 90% of carts on one row, 44 of 60 connections still wait on its commit.
- **Refunds**, **Postgres HA** (down: `503` + `Retry-After`), checkout re-optimising, auth, tax.
