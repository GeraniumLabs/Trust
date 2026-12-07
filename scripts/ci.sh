#!/usr/bin/env bash
# The checks that run on every push (and locally: `npm run ci`).
#   1. End-to-end checks against a local Worker with the heuristic judge.
#   2. Heuristic eval: no wrong merges or retirements, and no task regressions.
#   3. Oracle eval: a judge that answers from the gold labels must score 100% and pass every
#      task, which proves the write policy, the System One adapter and the gold data agree.
# No Cloudflare login or model is needed: the Worker runs without the Workers AI binding.
set -euo pipefail
cd "$(dirname "$0")/.."

export WRANGLER_SEND_METRICS=false
# A low per-visitor limit, so the e2e checks can hit it.
export TRUST_SPACES_PER_IP=3
# Sign-in without GitHub, with a throwaway cookie key, so the ownership checks run.
export TRUST_DEV_LOGIN=1
PIDS=()
# Stop each Worker with its children (npx -> wrangler -> workerd), so a port is free for the next one.
killtree() { local c; for c in $(pgrep -P "$1" 2>/dev/null); do killtree "$c"; done; kill "$1" 2>/dev/null || true; }
cleanup() { for p in "${PIDS[@]:-}"; do [ -n "$p" ] && killtree "$p"; done; }
trap cleanup EXIT

wait_for() { # url, log file
  for _ in $(seq 1 90); do curl -sf -o /dev/null "$1" && return 0; sleep 1; done
  echo "Timed out waiting for $1"; tail -50 "$2"; exit 1
}

node scripts/offline-config.mjs

# The operator's own Worker, for the checks that need operator powers: test/operator binds to the
# running Trust Worker's Operator entrypoint (through wrangler's local dev registry) on port 8789.
operator_harness() { # log file
  (cd test/operator && npx wrangler dev --port 8789 --inspector-port 9339 > "$1" 2>&1) &
  PIDS+=($!)
  wait_for http://localhost:8789/ "$1"
}

echo "== Worker with the heuristic judge"
npx wrangler dev -c .wrangler.offline.jsonc --port 8787 --var TRUST_JUDGE:heuristic --var "TRUST_SPACES_PER_IP:$TRUST_SPACES_PER_IP" --var TRUST_DEV_LOGIN:1 --var "TRUST_SESSION_KEY:ci-$RANDOM-$RANDOM-$RANDOM" --var "TRUST_SIGNING_KEY:ci-$RANDOM-$RANDOM-$RANDOM" > /tmp/trust-heuristic.log 2>&1 &
PIDS+=($!)
wait_for http://localhost:8787/ /tmp/trust-heuristic.log
operator_harness /tmp/trust-operator.log

echo "== End-to-end checks"
BASE_URL=http://localhost:8787 node test/e2e.mjs

echo "== Heuristic eval"
BASE_URL=http://localhost:8787 node eval/score.mjs --no-save --max-costly 0 --min-tasks 8
cleanup; PIDS=(); sleep 2

echo "== Demo and /new turned off (TRUST_DISABLE_DEMO=1, TRUST_DISABLE_NEW=1)"
npx wrangler dev -c .wrangler.offline.jsonc --port 8790 --var TRUST_JUDGE:heuristic --var TRUST_DISABLE_DEMO:1 --var TRUST_DISABLE_NEW:1 > /tmp/trust-disabled.log 2>&1 &
PIDS+=($!)
wait_for http://localhost:8790/ /tmp/trust-disabled.log
operator_harness /tmp/trust-operator-disabled.log
BASE_URL=http://localhost:8790 node test/disabled.mjs
cleanup; PIDS=(); sleep 2

echo "== Signing keys: none, then A, then a rotation to B, then B lost and replaced by C"
KEY_A="ci-a-$RANDOM-$RANDOM-$RANDOM"
KEY_B="ci-b-$RANDOM-$RANDOM-$RANDOM"
KEY_C="ci-c-$RANDOM-$RANDOM-$RANDOM"
# A port per phase, so a test never reaches the previous phase's Worker. Phases a and b share
# the local storage under .wrangler/state, so b sees what a signed.
signing_phase() { # phase, port, extra --var arguments...
  local phase=$1 port=$2 log=/tmp/trust-signing-$1.log; shift 2
  npx wrangler dev -c .wrangler.offline.jsonc --port "$port" --var TRUST_JUDGE:heuristic "$@" > "$log" 2>&1 &
  PIDS+=($!)
  wait_for "http://localhost:$port/" "$log"
  operator_harness "/tmp/trust-signing-$phase-operator.log"
  BASE_URL="http://localhost:$port" PHASE=$phase node test/signing.mjs
  cleanup; PIDS=(); sleep 2
}
signing_phase nokey 8791
signing_phase a 8792 --var "TRUST_SIGNING_KEY:$KEY_A"
signing_phase b 8793 --var "TRUST_SIGNING_KEY:$KEY_B" --var "TRUST_SIGNING_KEY_PREVIOUS:$KEY_A"
signing_phase c 8794 --var "TRUST_SIGNING_KEY:$KEY_C"
echo "== Per-space keys: a master key added (spaces get their own keys), then the master key missing"
KEK="ci-kek-$RANDOM-$RANDOM-$RANDOM"
signing_phase d 8795 --var "TRUST_SIGNING_KEY:$KEY_C" --var "TRUST_KEK:$KEK"
signing_phase e 8796 --var "TRUST_SIGNING_KEY:$KEY_C"
echo "== Per-space keys: rotation and revocation, then a master-key rotation"
KEK2="ci-kek2-$RANDOM-$RANDOM-$RANDOM"
signing_phase f 8797 --var "TRUST_SIGNING_KEY:$KEY_C" --var "TRUST_KEK:$KEK"
signing_phase g 8798 --var "TRUST_SIGNING_KEY:$KEY_C" --var "TRUST_KEK:$KEK2" --var "TRUST_KEK_PREVIOUS:$KEK"
signing_phase h 8800 --var "TRUST_SIGNING_KEY:$KEY_C" --var "TRUST_KEK:$KEK2"

echo "== Oracle eval"
unset TRUST_SPACES_PER_IP TRUST_DEV_LOGIN
node eval/oracle.mjs > /tmp/trust-oracle.log 2>&1 &
PIDS+=($!)
npx wrangler dev -c .wrangler.offline.jsonc --port 8788 --var TRUST_JUDGE:systemone --var TRUST_JUDGE_URL:http://127.0.0.1:8799 --var TRUST_JUDGE_MODEL:oracle > /tmp/trust-oracle-worker.log 2>&1 &
PIDS+=($!)
wait_for http://localhost:8788/ /tmp/trust-oracle-worker.log
BASE_URL=http://localhost:8788 node eval/score.mjs --no-save --require-perfect

echo "== All checks passed"
