# A 5-minute walkthrough

Each step shows one hard problem being handled live. You only need Docker and a browser.

```bash
docker compose up --build -d
```

Open http://localhost:8080 next to a terminal.

## 1. Load, and a server killed mid-checkout

```bash
SKIP_WAIT=1 ./harness/chaos.sh
```

To see it hold ten times in a row, with the payment provider frozen in every third run: `./harness/chaos-repeat.sh`.

**Watch the dashboard while it runs:**
- 5,000 checkouts hit both replicas (plus 500 carts that are reserved and abandoned).
- When 120 orders exist, `api1` is killed with `kill -9`. Its badge in the top bar turns red, then green again when it restarts.

**The script then prints:**
- How many checkouts were in flight when the server died.
- How many of those the surviving replica finished ("sagas finished by a different replica").
- That 500 replayed idempotency keys gave byte-identical answers.
- Every invariant, rechecked from the raw ledgers and the payment provider's ledger. It ends with `ALL INVARIANTS HOLD`.

## 2. No oversell, at the level of a single unit

- **Overview → "Every unit, accounted for":** `sold + held + available = initial`, live.
- **The stock-integrity tile:** the same equation, recomputed from the hold and allocation ledgers every 3 seconds.
- **Inventory:** filter to *Sold out online*. Those SKUs still show safety stock, because online orders can never take it.

## 3. A payment that timed out

- **Orders → Payment unknown, or Not charged:** open an order.
- **The stepper** shows where the saga stopped.
- **The activity list** shows which replica ran each step, and how the uncertain payment was settled with the provider:
  - charged → continue to allocation,
  - never arrived → release the stock.

## 4. Which node ships, and why

- **Overview → the map card:** the customer, the nodes chosen, and the extra node that "nearest node for each item" would have used. Click the order chips to flip through recent orders.
- **"Shipping saved this sale":** parcels and estimated cost saved against that baseline, summed over every confirmed order.
- **The benchmark on fixed carts:**

  ```bash
  docker compose run --rm harness npx tsx src/alloc-bench.ts
  ```

## 5. The tests behind it

```bash
docker compose run --build --rm tests
```

There are 58 tests:
- Concurrent holds across two connection pools (two "replicas").
- The last-unit race.
- Declined, unknown-then-charged and unknown-then-not-charged payments.
- Idempotent replays, including through HTTP on the other replica with the JSON keys in another order.
- Crash recovery after payment, and after a charge was sent but before its result was saved.
- Lease fencing per claim (a stalled driver loses even to its own replica's recovery loop), and lease renewal (a slow payment is never taken over while its replica is alive).
- A property test of the allocator against an exhaustive search, and a 50-line cart that stops at the 25 ms time budget.
- Input mistakes come back as `400`/`404`/`422`, never as a retryable `503`.
- The worked safety-stock example, including the "why this node" answer.
- Adversarial: expiry racing checkout, duplicate storms, deadlock-prone carts, a crash at every saga state with every provider outcome, delayed payment success, stale drivers, a provider outage, and 300 shoppers for 60 units (no "sold out" while a unit is left). Each ends with an audit of the records against the provider's ledger.
- The allocator through the database against brute force, including while other shoppers change the stock.

## 6. Try to break it

```bash
./harness/crash-points.sh      # kill -9 at each saga transition in turn, then check everything (about 15 min)
docker compose run --rm harness npx tsx src/check-selftest.ts   # corrupt the records 10 ways: the checker must catch each
docker compose run --rm harness npx tsx src/alloc-oracle.ts     # the allocator against brute force, 8,000+ carts
./harness/hot-sku.sh           # 90% of shoppers want one SKU: throughput, p95/p99, lock waiters (about 20 min)
```

The results, and what each run found and fixed, are in the README under "Adversarial testing".

To understand *why* it is built this way, read [`DESIGN.md`](DESIGN.md).
