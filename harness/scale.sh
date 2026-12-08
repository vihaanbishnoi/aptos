#!/usr/bin/env bash
# Does the engine slow down as the data grows? Same shoppers, same carts, same
# amount of stock per SKU; only the size of the network and catalogue changes:
#   small: 205 nodes x 50 SKUs      (~ 2,500 stock rows)
#   large: 1,020 nodes x 20,000 SKUs (~ 1,000,000 stock rows)
# Each is run with 50 and with 250 shoppers in flight. Payment timeouts are
# switched off here (the chaos run covers them) so the numbers show the engine.
#
#   ./harness/scale.sh               # N=3000 shoppers per run
# Reseeds the normal flash-sale data at the end.
set -euo pipefail
cd "$(dirname "$0")/.."
N=${N:-3000}
H="docker compose run --rm -T harness npx tsx"

docker compose build -q harness
# put the payment mock back even if a run fails
trap 'curl -s -XPOST localhost:4000/config -H "content-type: application/json" -d "{\"timeout_rate\":0.05}" >/dev/null' EXIT
run() { # name concurrency
  curl -s -XPOST localhost:4000/reset >/dev/null
  curl -s -XPOST localhost:4000/config -H 'content-type: application/json' -d '{"timeout_rate":0}' >/dev/null
  echo "  -- $2 shoppers in flight"
  $H src/load.ts --n "$N" --concurrency "$2" --replay 50 --run "$1-c$2" | tr '\r' '\n' \
    | grep -E 'Results|status counts|latency|identical'
}

echo "▶ small: 205 nodes, 50 SKUs"
$H src/scale.ts --stores 200 --warehouses 5 --skus 50 --per-sku 40 | grep seeded
run small 50
$H src/scale.ts --stores 200 --warehouses 5 --skus 50 --per-sku 40 >/dev/null
run small 250

echo; echo "▶ large: 1,020 nodes, 20,000 SKUs"
$H src/scale.ts --stores 1000 --warehouses 20 --skus 20000 --per-sku 40
run large 50
$H src/scale.ts --stores 1000 --warehouses 20 --skus 20000 --per-sku 40 >/dev/null
run large 250

echo; echo "▶ restoring the flash-sale seed"
$H src/seed.ts --force
