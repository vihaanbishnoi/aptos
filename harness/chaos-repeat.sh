#!/usr/bin/env bash
# One chaos run could pass by luck. This repeats it, rotating what fails:
# kill -9 api1, kill -9 api2, freeze the payment provider. Each run is 5,000
# checkouts with a full invariant check. After the last run it waits for every
# hold to expire and checks that reserved stock is back to 0.
#
#   ./harness/chaos-repeat.sh          # 10 runs (~8 min) + the expiry wait (~5 min)
#   RUNS=3 SKIP_WAIT=1 ./harness/chaos-repeat.sh
set -uo pipefail
cd "$(dirname "$0")/.."
RUNS=${RUNS:-10}
VICTIMS=(api1 api2 payment)
OUT=harness/out/chaos-repeat.md
mkdir -p harness/out
fail=0

printf '| Run | What failed | Checkouts fired | Checkouts in flight | Finished by the other replica | Client retries | Replays identical | Checkout p99 | Invariants |\n|---|---|---|---|---|---|---|---|---|\n' > "$OUT"
for i in $(seq 1 "$RUNS"); do
  v=${VICTIMS[$(( (i - 1) % 3 ))]}
  echo "▶ run $i/$RUNS: $v"
  log=$(SKIP_WAIT=1 VICTIM=$v ./harness/chaos.sh 2>&1 | tr '\r' '\n' | sed 's/\x1b\[[0-9;]*m//g')
  code=$?
  fired=$(grep -oE 'checkout calls fired: [0-9]+' <<<"$log" | grep -oE '[0-9]+$')
  inflight=$(grep -oE 'with [0-9]+ checkouts in flight' <<<"$log" | grep -oE '[0-9]+' | head -1)
  handed=$(grep -oE 'than the one that started them: [0-9]+' <<<"$log" | tail -1 | grep -oE '[0-9]+$')
  retries=$(grep -oE 'after errors: [0-9]+' <<<"$log" | grep -oE '[0-9]+$')
  replay=$(grep -oE 'replayed [0-9]+ random keys on the other replica: [0-9]+ identical' <<<"$log" | grep -oE '[0-9]+ identical' | grep -oE '[0-9]+')
  p99=$(grep -oE 'p99 [0-9]+ ms' <<<"$log" | head -1 | sed -E 's/p99 ([0-9]+) ms/\1/')
  holds=$(grep -c 'ALL INVARIANTS HOLD' <<<"$log")
  if [ "$code" -eq 0 ] && [ "$holds" -ge 2 ]; then verdict='all hold'; else verdict='**FAILED**'; fail=1; echo "$log" > "harness/out/chaos-run-$i.log"; fi
  what=$([ "$v" = payment ] && echo 'payment provider frozen 8 s' || echo "kill -9 $v")
  printf '| %s | %s | %s | %s | %s | %s | %s / 500 | %s ms | %s |\n' "$i" "$what" "${fired:-?}" "${inflight:-?}" "${handed:-?}" "${retries:-?}" "${replay:-?}" "${p99:-?}" "$verdict" | tee -a "$OUT"
done

if [ -z "${SKIP_WAIT:-}" ]; then
  echo "▶ waiting for every hold to expire, then the quiescent check"
  if docker compose run --rm -T harness npx tsx src/check.ts --wait 380 | tr '\r' '\n' | tail -14; then
    echo; echo 'After the last run: reserved stock returned to 0 and no saga was left open.' | tee -a "$OUT"
  else fail=1; fi
fi
echo; cat "$OUT"
exit $fail
