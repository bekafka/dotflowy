#!/usr/bin/env bash
# P2 acceptance run: fresh data dir -> migrations -> auth + node CRUD ->
# concurrent op burst -> transaction coverage report -> schema dump -> restart.
#
# Usage (on the box that holds the checkout, from the repo root):
#   bash tools/verify-p2.sh                 # N=150 concurrent ops
#   N=500 bash tools/verify-p2.sh
#
# Uses its own port (PORT, default 20000 + pid) and its own data dir copy of the
# app db, and kills only bun processes whose cwd is this checkout, so it can run
# next to a server you already have on 8787.
#
# Artifacts: $ART (default /tmp/p2-<pid>): server.log, probe.log, stress.log,
# schema-app.json, schema-do.json, creds.
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
N=${N:-150}
PORT=${PORT:-$((20000 + ($$ % 20000)))}
BASE="http://127.0.0.1:$PORT"
ART=${ART:-/tmp/p2-$$}
mkdir -p "$ART"
# Hermetic: each server launch below pins the data dir, TLS and the locale
# overlay, so this run cannot inherit a checkout's `.env.local` or `certs/`.
# Without that, a machine holding real certs starts the server on https while
# this script curls http, and every probe fails with 000 for the wrong reason.
# (Applied per launch, not exported: `bun --env-file` does not override an
# inherited variable, so an export here would also defeat tools/parity.sh's
# own self.env.)
PIN=(DATA_DIR=data TLS_CERT=/nonexistent TLS_KEY=/nonexistent HOST_LOCALE=)
FAILED=0
step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
bad() { echo "FAIL: $*"; FAILED=1; }

kill_strays() {
  for pid in $(pgrep -f 'build/server\.js' 2>/dev/null || true); do
    cwd=$(readlink "/proc/$pid/cwd" 2>/dev/null) || continue
    [ "$cwd" = "$ROOT" ] || continue
    [ "$pid" = "$$" ] && continue
    kill "$pid" 2>/dev/null || true
  done
}

start_server() {
  HOST_LOG_REQUESTS=0 PORT="$PORT" HOST_TRACE_TRANSACTIONS="${TRACE:-1}" \
    env "${PIN[@]}" nohup bun --env-file=.env.local build/server.js >> "$ART/server.log" 2>&1 &
  echo $! > "$ART/server.pid"
  for _ in $(seq 1 60); do
    sleep 0.2
    [ "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/auth-config")" = 200 ] && return 0
  done
  return 1
}

step "1 build"
kill_strays
bun host/build.ts || exit 1

step "2 fresh data dir + start on port $PORT"
rm -rf data/app.db data/app.db-wal data/app.db-shm data/dos data/host.lock
: > "$ART/server.log"
start_server || bad "server did not come up on $PORT"
curl -s "$BASE/api/auth-config"; echo

step "3 migration count"
MIGRATIONS=$(ls migrations/*.sql | wc -l | tr -d ' ')
APPLIED=$(bun -e 'import {Database} from "bun:sqlite"; const db = new Database("data/app.db"); console.log(db.prepare("SELECT count(*) AS n FROM _selfhost_migrations").get().n)' 2>/dev/null)
echo "migration files: $MIGRATIONS / applied rows: ${APPLIED:-0}"
[ "${APPLIED:-0}" = "$MIGRATIONS" ] || bad "applied ${APPLIED:-0} of $MIGRATIONS migrations"

step "4 auth + node CRUD (tools/probe-p1.sh)"
BASE="$BASE" CREDS_FILE="$ART/creds" bash tools/probe-p1.sh > "$ART/probe.log" 2>&1
grep -E '^(PASS|FAIL|ALL PASS|FAILURES PRESENT)' "$ART/probe.log" || true
grep -q '^ALL PASS' "$ART/probe.log" || bad "probe did not pass"

step "5 concurrent op burst (N=$N)"
EMAIL=$(sed -n '1p' "$ART/creds")
PASSWORD=$(sed -n '2p' "$ART/creds")
BASE="$BASE" N="$N" EMAIL="$EMAIL" PASSWORD="$PASSWORD" bun tools/stress-ops.ts > "$ART/stress.log" 2>&1 \
  || bad "stress run failed"
cat "$ART/stress.log"
grep -q '"failed": 0' "$ART/stress.log" || bad "stress reported failures"

step "6 transaction coverage (all 12 sites, real writes)"
SITES=$(grep -o 'storage\.transactionSync' worker/*.ts | wc -l | tr -d ' ')
HOST_TRACE_TRANSACTIONS=1 bun host/build.ts tools/cover-txn.ts > "$ART/cover-build.log" 2>&1 \
  || bad "cover-txn build failed"
COVER_DIR="$ART/cover-data" HOST_TRACE_TRANSACTIONS=1 bun build/tools/cover-txn.js \
  > "$ART/cover.log" 2>&1 || bad "cover-txn run failed"
grep '^\[cover\]' "$ART/cover.log" | grep -v ': \[\]' || true
REACHED=$(grep '^\[txn\] first transactionSync' "$ART/cover.log" | sort -u | wc -l | tr -d ' ')
echo "transactionSync call sites in worker/: $SITES / distinct sites driven by real writes: $REACHED"
grep '^\[txn\]' "$ART/cover.log" | sort -u || true
if [ "$REACHED" != "$SITES" ]; then
  bad "covered $REACHED of $SITES transactionSync sites"
  SITES_REPORT=$(grep -o 'worker/outline-do\.ts:[0-9]*' <<< "$(grep '^\[txn\]' "$ART/cover.log" | sort -u)" | cut -d: -f2 | sort -n | tr '\n' ' ')
  echo "covered lines: $SITES_REPORT"
  echo "expected lines: $(grep -n 'storage\.transactionSync' worker/outline-do.ts | cut -d: -f1 | tr '\n' ' ')"
fi

step "7 schema dump"
bun tools/schema-dump.ts data/app.db > "$ART/schema-app.json"
shopt -s nullglob
DO_DBS=(data/dos/UserOutlineDO/*.db)
shopt -u nullglob
if [ ${#DO_DBS[@]} -gt 0 ]; then
  bun tools/schema-dump.ts "${DO_DBS[@]}" > "$ART/schema-do.json"
  echo "app.db objects: $(grep -c '"name"' "$ART/schema-app.json") / DO objects: $(grep -c '"name"' "$ART/schema-do.json")"
else
  bad "no DO database was created"
fi

step "8 restart and re-read"
kill "$(cat "$ART/server.pid")" 2>/dev/null
sleep 1
start_server || bad "server did not come back on $PORT"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -c "$ART/jar" -X POST "$BASE/api/auth/sign-in/email" \
  -H 'content-type: application/json' --data "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\"}")
NODES=$(curl -s -o /dev/null -w '%{http_code}' -b "$ART/jar" "$BASE/api/nodes")
echo "sign-in $CODE / nodes $NODES"
[ "$CODE" = 200 ] && [ "$NODES" = 200 ] || bad "restart path broken"

step "9 single-writer lock"
OUT=$(PORT=$((PORT + 1)) env "${PIN[@]}" bun --env-file=.env.local build/server.js 2>&1 || true)
case "$OUT" in
  *"already in use"*) echo "PASS (second process refused)" ;;
  *) echo "$OUT" | tail -3; echo "FAIL (second process started)"; FAILED=1 ;;
esac

step "10 parity against the workerd reference"
kill "$(cat "$ART/server.pid")" 2>/dev/null
sleep 1
if bash tools/parity.sh > "$ART/parity.log" 2>&1; then
  grep -E '^PASS|^tables compared|^DO tables compared' "$ART/parity.log"
  echo "PASS (responses and schema identical to the reference runtime)"
else
  bad "parity against the reference runtime failed"
  grep -E '^FAIL|^PARITY' "$ART/parity.log"
fi

step "result"
kill "$(cat "$ART/server.pid")" 2>/dev/null
echo "artifacts: $ART"
[ "$FAILED" = 0 ] && echo "P2 VERIFY: ALL PASS" || echo "P2 VERIFY: FAILURES PRESENT"
exit "$FAILED"
