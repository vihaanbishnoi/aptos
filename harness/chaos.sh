#!/usr/bin/env bash
# Definition-of-done run: 5,000 concurrent checkouts on two replicas, kill -9 one
# replica mid-run, verify invariants, then wait for holds to expire and verify
# that reserved stock returns to 0.
#
#   ./chaos.sh                 # full run (waits up to 6 min for quiescence)
#   SKIP_WAIT=1 ./chaos.sh     # skip the 6 minute wait
#   CONCURRENCY=5000 ./chaos.sh  # all 5,000 checkouts in flight at once (default 250 shoppers)
#   VICTIM=api2 ./chaos.sh     # kill the other replica
#   VICTIM=payment ./chaos.sh  # freeze the payment provider for 8 s instead (a hung provider:
#                              # every call times out, then must be reconciled)
set -euo pipefail
cd "$(dirname "$0")/.."
VICTIM=${VICTIM:-api1}
N=${N:-5000}
# Everything runs inside the compose network: only Docker is needed on the host.
H="docker compose run --rm -T harness npx tsx"

docker compose build -q harness
echo "▶ reseeding stock and resetting the payment ledger"
$H src/seed.ts --force >/dev/null
curl -s -XPOST localhost:4000/reset >/dev/null

echo "▶ starting load: $N checkouts across api1 + api2"
$H src/load.ts --n "$N" --concurrency "${CONCURRENCY:-250}" --replay 500 &
LOAD=$!

# Kill only once checkouts are actually in flight (a fixed sleep can miss a fast run).
KILL_AT=${KILL_AT:-120}
until [ "$(docker compose exec -T postgres psql -U app -d inventory -tAc 'SELECT count(*) FROM orders' 2>/dev/null || echo 0)" -ge "$KILL_AT" ]; do sleep 0.2; done
INFLIGHT=$(docker compose exec -T postgres psql -U app -d inventory -tAc \
  "SELECT count(*) FROM orders WHERE state IN ('RESERVATION_CONFIRMED','PAYMENT_PENDING','PAYMENT_UNKNOWN','PAID')")
if [ "$VICTIM" = payment ]; then
  # The mock keeps its ledger in memory, as a real provider never would lose it,
  # so the provider is frozen rather than killed.
  echo; echo "🧊 freezing the payment provider with $INFLIGHT checkouts in flight"
  docker compose pause payment >/dev/null
  sleep 8
  echo "↻ unfreezing the payment provider"
  docker compose unpause payment >/dev/null
else
  echo; echo "💥 kill -9 $VICTIM with $INFLIGHT checkouts in flight"
  docker compose kill -s KILL "$VICTIM" >/dev/null
  sleep 8
  echo "↻ restarting $VICTIM"
  docker compose start "$VICTIM" >/dev/null
fi

wait $LOAD && LOAD_OK=1 || LOAD_OK=0
echo; echo "▶ invariants right after the run"
$H src/check.ts && NOW_OK=1 || NOW_OK=0

if [ -z "${SKIP_WAIT:-}" ]; then
  echo; echo "▶ waiting for every hold to expire or complete (panel: 'after 6 minutes, reserved stock is 0')"
  $H src/check.ts --wait 380
else
  $H src/check.ts
fi
[ "$NOW_OK" = 1 ] || { echo "invariants failed right after the run"; exit 1; }
[ "$LOAD_OK" = 1 ] || { echo "load script failed: replay differences, new records on replay, or unanswered requests"; exit 1; }
