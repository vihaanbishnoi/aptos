#!/usr/bin/env bash
# Definition-of-done run: 5,000 concurrent checkouts on two replicas, kill -9 one
# replica mid-run, verify invariants, then wait for holds to expire and verify
# that reserved stock returns to 0.
#
#   ./chaos.sh                 # full run (waits up to 6 min for quiescence)
#   SKIP_WAIT=1 ./chaos.sh     # skip the 6 minute wait
#   VICTIM=api2 ./chaos.sh     # kill the other replica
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

echo "▶ starting load: $N shoppers across api1 + api2"
$H src/load.ts --n "$N" --concurrency 250 --replay 500 &
LOAD=$!

sleep 6
echo; echo "💥 kill -9 $VICTIM (mid-checkout)"
docker kill -s KILL "$VICTIM" >/dev/null
sleep 8
echo "↻ restarting $VICTIM"
docker start "$VICTIM" >/dev/null

wait $LOAD && LOAD_OK=1 || LOAD_OK=0
echo; echo "▶ invariants right after the run"
$H src/check.ts || true

if [ -z "${SKIP_WAIT:-}" ]; then
  echo; echo "▶ waiting for every hold to expire or complete (panel: 'after 6 minutes, reserved stock is 0')"
  $H src/check.ts --wait 380
else
  $H src/check.ts
fi
[ "$LOAD_OK" = 1 ] || { echo "load script reported replay differences"; exit 1; }
