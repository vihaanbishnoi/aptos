#!/usr/bin/env bash
# Hot-SKU contention, reproducibly: each configuration R times, interleaved, from
# a fresh seed and an empty provider ledger, with the payment mock pinned to
# "charged" so its random declines and timeouts cannot move the latencies.
#
#   ./harness/hot-sku.sh                     # R=5
#   LABEL=after R=5 ./harness/hot-sku.sh     # tag the runs, e.g. after a change
#
# Results: harness/out/hot-sku.jsonl (one JSON line per run), summary printed.
set -euo pipefail
cd "$(dirname "$0")/.."
R=${R:-5}; N=${N:-3000}; C=${C:-64}; LABEL=${LABEL:-baseline}
H="docker compose run --rm -T harness npx tsx"
CONFIGS=${CONFIGS:-"hold:0.9:1:0 hold:0:1:0 hold:0.9:8:0 checkout:0.9:1:0 checkout:0:1:0 hold:0.9:4:900"}
pin() { curl -s -XPOST localhost:4000/config -H 'content-type: application/json' -d "$1" >/dev/null; }
trap 'pin "{\"force\":null}"' EXIT
docker compose build -q harness
for i in $(seq 1 "$R"); do
  for cfg in $CONFIGS; do
    IFS=: read -r mode hot nodes units <<<"$cfg"
    $H src/seed.ts --force >/dev/null 2>&1
    curl -s -XPOST localhost:4000/reset >/dev/null; pin '{"force":"charged"}'
    $H src/hot-sku.ts --mode "$mode" --n "$N" --c "$C" --hot "$hot" --hot-nodes "$nodes" --hot-units "$units" \
      --label "$LABEL" 2>&1 | grep -E "throughput|latency|lock waiters|rolled back" | tr '\n' ' ' | sed "s/^/[$i $cfg] /"; echo
  done
done
pin '{"force":null}'
$H src/seed.ts --force >/dev/null 2>&1; curl -s -XPOST localhost:4000/reset >/dev/null
$H src/hot-sku-summary.ts --label "$LABEL"
