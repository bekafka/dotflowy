#!/usr/bin/env bash
# P3 acceptance run: fresh data dir -> auth -> two live sockets -> broadcast ->
# 20 concurrent writes on the frame stream -> reconnect resume -> restart.
#
# Usage (from the repo root, on the box that holds the checkout):
#   bash tools/verify-p3.sh
#   N=50 bash tools/verify-p3.sh
#
# Own port, own data dir, kills only bun processes whose cwd is this checkout.
# Artifacts: $ART (default /tmp/p3-<pid>): server.log, probe.log, sync.log, creds.
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
N=${N:-20}
PORT=${PORT:-$((30000 + ($$ % 20000)))}
BASE="http://127.0.0.1:$PORT"
ART=${ART:-/tmp/p3-$$}
mkdir -p "$ART"
# Hermetic: see tools/verify-p2.sh — pin the data dir, TLS and locale so a
# checkout's `.env.local` / `certs/` cannot turn this into an https run.
# `env "${PIN[@]}"` at each launch; `bun --env-file` never overrides an
# inherited variable, so exporting these here would leak into tools/parity.sh.
PIN=(DATA_DIR=data TLS_CERT=/nonexistent TLS_KEY=/nonexistent HOST_LOCALE=)
FAILED=0
step() { printf '\n\033[1m== %s ==\033[0m\n' "$*"; }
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
  HOST_LOG_REQUESTS=0 PORT="$PORT" \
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
# OAuth discovery must advertise the port we actually listen on, or a CLI with
# BETTER_AUTH_URL pinned to a different port refuses to log in.
RESOURCE=$(curl -s "$BASE/.well-known/oauth-protected-resource/mcp")
echo "$RESOURCE"
case "$RESOURCE" in
  *":$PORT/mcp"*) echo "PASS OAuth metadata follows PORT=$PORT" ;;
  *) bad "OAuth metadata does not point at port $PORT" ;;
esac

step "3 auth (tools/probe-p1.sh)"
BASE="$BASE" CREDS_FILE="$ART/creds" bash tools/probe-p1.sh > "$ART/probe.log" 2>&1
grep -E '^(PASS|FAIL|ALL PASS|FAILURES PRESENT)' "$ART/probe.log" || true
grep -q '^ALL PASS' "$ART/probe.log" || bad "probe did not pass"

step "4 live sync: snapshot + broadcast + $N concurrent + resume"
EMAIL=$(sed -n '1p' "$ART/creds")
PASSWORD=$(sed -n '2p' "$ART/creds")
BASE="$BASE" N="$N" EMAIL="$EMAIL" PASSWORD="$PASSWORD" bun tools/sync-probe.ts > "$ART/sync.log" 2>&1 \
  || bad "sync probe failed"
cat "$ART/sync.log"
grep -q 'SYNC PROBE: ALL PASS' "$ART/sync.log" || bad "sync probe did not pass"

step "5 restart keeps the outline, sockets reconnect"
kill "$(cat "$ART/server.pid")" 2>/dev/null || true
sleep 1
start_server || bad "server did not come back on $PORT"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/api/auth/sign-in/email" \
  -H 'content-type: application/json' \
  --data "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\"}")
[ "$CODE" = 200 ] && echo "PASS sign-in after restart" || bad "sign-in after restart: $CODE"

step "6 single writer still enforced"
DATA_DIR=${DATA_DIR:-data}
OUT=$(PORT=$((PORT + 1)) HOST_LOG_REQUESTS=0 env "${PIN[@]}" bun --env-file=.env.local build/server.js 2>&1 || true)
case "$OUT" in
  *"already in use"*) echo "PASS second writer refused" ;;
  *) echo "$OUT" | tail -3; bad "second writer was not refused" ;;
esac

echo
if [ "$FAILED" = 0 ]; then echo "P3 VERIFY: ALL PASS (artifacts in $ART)"; else echo "P3 VERIFY: FAILURES PRESENT (see $ART)"; fi
exit "$FAILED"
