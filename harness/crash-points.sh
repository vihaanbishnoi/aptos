#!/usr/bin/env bash
# kill -9 at every saga transition, on the live stack. For each crash point,
# api1 is recreated so that it SIGKILLs itself at that point (with some
# probability per pass), Docker restarts it, and the load keeps going against
# both replicas. After each run every invariant is checked; after the last,
# the script waits for every hold to expire and checks again.
#
#   ./harness/crash-points.sh            # all points, 1,500 checkouts each
#   SKIP_WAIT=1 ./harness/crash-points.sh
set -uo pipefail
cd "$(dirname "$0")/.."
N=${N:-1500}
H="docker compose run --rm -T harness npx tsx"
OUT=harness/out/crash-points.md
mkdir -p harness/out
fail=0
# point:probability. Only ~350 of the checkouts reach payment (the rest find the
# stock gone), and api1 sees half of them, so the rates are high enough for
# several kills per point. after_unknown runs with the provider timing out 25%.
POINTS=${POINTS:-"hold_uncommitted:0.03 order_created:0.08 before_charge:0.08 after_charge:0.08 after_unknown:0.6 after_paid:0.08 release_uncommitted:0.15"}

healthy() { for i in $(seq 1 60); do curl -sf localhost:3001/health >/dev/null && curl -sf localhost:3002/health >/dev/null && return 0; sleep 1; done; return 1; }
restore() { CRASH_POINTS= CRASH_RATE=0 docker compose up -d api1 >/dev/null 2>&1; }
trap restore EXIT

docker compose build -q harness
printf '| Crash point | api1 killed | Checkouts fired | Unanswered | Replays identical | Invariants right after |\n|---|---|---|---|---|---|\n' > "$OUT"
for pr in $POINTS; do
  p=${pr%%:*}; rate=${pr##*:}
  echo "▶ $p (p=$rate)"
  CRASH_POINTS=$p CRASH_RATE=$rate docker compose up -d api1 >/dev/null 2>&1
  healthy || { echo "replicas not healthy"; fail=1; continue; }
  $H src/seed.ts --force >/dev/null 2>&1
  curl -s -XPOST localhost:4000/reset >/dev/null
  t=0.05; [ "$p" = after_unknown ] && t=0.25
  curl -s -XPOST localhost:4000/config -H 'content-type: application/json' -d "{\"timeout_rate\":$t}" >/dev/null
  r0=$(docker inspect -f '{{.RestartCount}}' api1)
  log=$($H src/load.ts --n "$N" --replay 300 2>&1 | tr '\r' '\n' | sed 's/\x1b\[[0-9;]*m//g')
  load_ok=$?
  kills=$(( $(docker inspect -f '{{.RestartCount}}' api1) - r0 ))
  fired=$(grep -oE 'checkout calls fired: [0-9]+' <<<"$log" | grep -oE '[0-9]+$')
  unans=$(grep -oE 'without an answer after retries: [0-9]+' <<<"$log" | grep -oE '[0-9]+$')
  same=$(grep -oE '[0-9]+ identical' <<<"$log" | grep -oE '[0-9]+')
  healthy
  if $H src/check.ts >/dev/null 2>&1; then inv='all hold'; else inv='**FAILED**'; fail=1; $H src/check.ts > "harness/out/crash-$p.log" 2>&1; fi
  # a point that never fired proves nothing: fail rather than report a pass
  [ "${kills:-0}" -gt 0 ] || { inv="$inv, **never crashed**"; fail=1; }
  [ "$load_ok" -eq 0 ] || { fail=1; echo "$log" > "harness/out/crash-$p-load.log"; }
  printf '| `%s` | %s | %s | %s | %s / 300 | %s |\n' "$p" "$kills" "${fired:-?}" "${unans:-?}" "${same:-?}" "$inv" | tee -a "$OUT"
done
restore; healthy
curl -s -XPOST localhost:4000/config -H 'content-type: application/json' -d '{"timeout_rate":0.05}' >/dev/null
if [ -z "${SKIP_WAIT:-}" ]; then
  echo "▶ waiting for every hold to expire, then the quiescent check"
  if $H src/check.ts --wait 380 | tr '\r' '\n' | tail -25; then echo; echo 'After the last run: reserved stock returned to 0, no saga open, no charge in flight.' | tee -a "$OUT"; else fail=1; fi
fi
echo; cat "$OUT"
exit $fail
