#!/usr/bin/env bash
# P4 acceptance run: standalone bundle (no node_modules) -> deep links ->
# retired routes -> cron backup + admin restore -> 10 restarts -> TLS -> memory.
#
# Usage (from the repo root, on the box that holds the checkout):
#   bash tools/verify-p4.sh
#
# Own port, own data dir, kills only bun processes whose cwd is this checkout.
# Artifacts: $ART (default /tmp/p4-<pid>): server.log, probe.log, backups…
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
PORT=${PORT:-$((30000 + ($$ % 20000)))}
BASE="http://127.0.0.1:$PORT"
ART=${ART:-/tmp/p4-$$}
DATA="$ART/data"
mkdir -p "$ART"
FAILED=0
step() { printf '\n\033[1m== %s ==\033[0m\n' "$*"; }
pass() { echo "PASS $*"; }
bad() { echo "FAIL: $*"; FAILED=1; }

kill_strays() {
  for pid in $(pgrep -f 'server\.js' 2>/dev/null || true); do
    cwd=$(readlink "/proc/$pid/cwd" 2>/dev/null) || continue
    case "$cwd" in "$ROOT"|"$ART"/*) kill "$pid" 2>/dev/null || true ;; esac
  done
}

# start_server [extra env assignments...]
start_server() {
  env PORT="$PORT" DATA_DIR="$DATA" HOST_LOG_REQUESTS=0 HOST_LOCALE= SIGNUP_OPEN=true \
    TLS_CERT="$ART/no-tls.pem" TLS_KEY="$ART/no-tls.pem" "$@" \
    nohup bun --env-file=.env.local build/server.js >> "$ART/server.log" 2>&1 &
  echo $! > "$ART/server.pid"
  for _ in $(seq 1 60); do
    sleep 0.2
    [ "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/auth-config")" = 200 ] && return 0
  done
  return 1
}

stop_server() {
  [ -f "$ART/server.pid" ] && kill "$(cat "$ART/server.pid")" 2>/dev/null
  sleep 0.5
}

step "1 build"
kill_strays
bun host/build.ts || exit 1
# The server bundle does not build the client; a missing dist/client turns every
# page load into 404 and buries the real failure under 40 cascade checks.
if [ ! -f dist/client/_shell.html ]; then
  bad "dist/client is missing — run 'bun run build' first (and copy _shell.html to index.html)"
  exit 1
fi

step "2 standalone bundle: server.js + client/ + migrations/, no node_modules"
rm -rf "$ART/standalone"
mkdir -p "$ART/standalone"
cp build/server.js "$ART/standalone/"
cp -r migrations "$ART/standalone/"
cp -r dist/client "$ART/standalone/client"
(cd "$ART/standalone" && PORT=$((PORT + 3)) DATA_DIR="$ART/standalone/data" \
  BETTER_AUTH_URL="http://127.0.0.1:$((PORT + 3))" BETTER_AUTH_SECRET=standalone-secret-000000000000 \
  SIGNUP_OPEN=true CLIENT_DIR=client TLS_CERT="$ART/no-tls.pem" TLS_KEY="$ART/no-tls.pem" \
  nohup bun server.js > "$ART/standalone.log" 2>&1 & echo $! > "$ART/standalone.pid")
for _ in $(seq 1 40); do
  sleep 0.2
  [ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$((PORT + 3))/api/auth-config")" = 200 ] && break
done
SCODE=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$((PORT + 3))/api/auth-config")
[ "$SCODE" = 200 ] && pass "standalone server answers ($(du -h build/server.js | cut -f1) bundle, no node_modules)" \
  || { bad "standalone server: $SCODE"; tail -5 "$ART/standalone.log"; }
kill "$(cat "$ART/standalone.pid")" 2>/dev/null

step "3 fresh data dir + start on port $PORT"
stop_server
rm -rf "$DATA"
: > "$ART/server.log"
start_server || bad "server did not come up on $PORT"

step "4 static: deep links fall back to the SPA, junk assets 404"
for path in / /some/deep/link "/00000000-0000-4000-8000-000000000000"; do
  R=$(curl -s -o /dev/null -w '%{http_code} %{content_type}' "$BASE$path")
  case "$R" in 200\ text/html*) pass "GET $path -> $R" ;; *) bad "GET $path -> $R" ;; esac
done
R=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/assets/nope-12345678.js")
[ "$R" = 404 ] && pass "missing hashed asset -> 404" || bad "missing asset -> $R"
# The app gates /api/* before routing, so an unknown route is 401, not 404.
R=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/definitely-not-a-route")
case "$R" in 401|404) pass "unknown /api route -> $R" ;; *) bad "unknown /api route -> $R" ;; esac

step "5 retired routes: waitlist and admin invite are gone, signup is opt-in"
for route in /api/waitlist /api/admin/invite /api/admin/waitlist; do
  R=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE$route" \
    -H 'content-type: application/json' --data '{}')
  case "$R" in 401|404) pass "POST $route -> $R (retired)" ;; *) bad "POST $route -> $R (expected 401/404)" ;; esac
done
R=$(curl -s "$BASE/api/auth-config")
case "$R" in *'"signupOpen":true'*) pass "auth-config reports signupOpen=true (SIGNUP_OPEN)" ;; *) bad "auth-config: $R" ;; esac

step "6 auth + a node worth backing up (tools/probe-p1.sh)"
BASE="$BASE" DB="$DATA/app.db" SIGNUP_OPEN=true CREDS_FILE="$ART/creds" bash tools/probe-p1.sh > "$ART/probe.log" 2>&1
grep -E '^(PASS|FAIL|ALL PASS|FAILURES PRESENT)' "$ART/probe.log" || true
grep -q '^ALL PASS' "$ART/probe.log" || bad "probe did not pass"
EMAIL=$(sed -n '1p' "$ART/creds")
PASSWORD=$(sed -n '2p' "$ART/creds")

step "7 cron backup: insert a node, kill -USR2, expect data/backups/**/<date>.json"
JAR="$ART/jar"; rm -f "$JAR"
curl -s -c "$JAR" -o /dev/null -X POST "$BASE/api/auth/sign-in/email" \
  -H 'content-type: application/json' --data "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\"}"
NODE='{"id":"p4backup","parentId":null,"prevSiblingId":null,"text":"survives a backup","isTask":false,"completed":false,"collapsed":false,"bookmarkedAt":null,"locked":false,"mirrorOf":null,"createdAt":1,"updatedAt":1,"origin":null,"kind":null}'
curl -s -b "$JAR" -o /dev/null -X POST "$BASE/api/nodes" -H 'content-type: application/json' \
  --data "{\"ops\":[{\"op\":\"insert\",\"value\":$NODE}],\"clientId\":\"p4-probe\"}"
kill -USR2 "$(cat "$ART/server.pid")"
BACKUP=""
for _ in $(seq 1 50); do
  sleep 0.2
  BACKUP=$(find "$DATA/backups" -name '*.json' -type f 2>/dev/null | head -1)
  [ -n "$BACKUP" ] && break
done
if [ -n "$BACKUP" ]; then
  pass "backup written: ${BACKUP#"$DATA"/} ($(wc -c < "$BACKUP") bytes)"
  grep -q p4backup "$BACKUP" && pass "backup contains the node" || bad "backup is missing the node"
else
  bad "no backup file under $DATA/backups"
fi

step "8 admin API: list + restore the snapshot (requires ADMIN_EMAILS)"
stop_server
start_server ADMIN_EMAILS="$EMAIL" || bad "server did not restart with ADMIN_EMAILS"
CODE=$(curl -s -b "$JAR" -G --data-urlencode "email=$EMAIL" -o "$ART/backups.json" -w '%{http_code}' "$BASE/api/admin/backups")
[ "$CODE" = 200 ] && grep -q '"key"' "$ART/backups.json" \
  && pass "GET /api/admin/backups -> 200 $(head -c 80 "$ART/backups.json")" \
  || bad "GET /api/admin/backups -> $CODE"
DATE=$(date -u +%F)
CODE=$(curl -s -b "$JAR" -o "$ART/restore.json" -w '%{http_code}' -X POST "$BASE/api/admin/restore-snapshot" \
  -H 'content-type: application/json' --data "{\"email\":\"$EMAIL\",\"date\":\"$DATE\"}")
if [ "$CODE" = 200 ] && grep -q '"nodes":1' "$ART/restore.json"; then
  pass "POST /api/admin/restore-snapshot -> 200, 1 node restored"
else
  bad "restore-snapshot -> $CODE $(head -c 120 "$ART/restore.json")"
fi

step "9 ten restarts, each serving within 2s, data intact"
for i in $(seq 1 10); do
  stop_server
  START=$(date +%s%N)
  start_server || { bad "restart $i did not come up"; break; }
  MS=$(( ($(date +%s%N) - START) / 1000000 ))
  NODES=$(curl -s -b "$JAR" "$BASE/api/nodes")
  case "$NODES" in *p4backup*) OK=data ;; *) OK=MISSING ;; esac
  if [ "$MS" -le 2000 ] && [ "$OK" = data ]; then
    printf 'PASS restart %2d: %4dms, node present\n' "$i" "$MS"
  else
    bad "restart $i: ${MS}ms, node $OK"
  fi
done

step "10 TLS: same checkout, certs/ in place, https answered and http refused"
TPORT=$((PORT + 2))
env PORT="$TPORT" DATA_DIR="$DATA-tls" HOST_LOG_REQUESTS=0 \
  nohup bun --env-file=.env.local build/server.js >> "$ART/tls.log" 2>&1 &
echo $! > "$ART/tls.pid"
for _ in $(seq 1 40); do
  sleep 0.2
  [ "$(curl -sk -o /dev/null -w '%{http_code}' "https://127.0.0.1:$TPORT/api/auth-config")" = 200 ] && break
done
TC=$(curl -sk -o /dev/null -w '%{http_code}' "https://127.0.0.1:$TPORT/api/auth-config")
HC=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$TPORT/api/auth-config")
[ "$TC" = 200 ] && pass "https -> 200" || bad "https -> $TC"
[ "$HC" = 000 ] && pass "plain http -> refused" || bad "plain http -> $HC (expected 000)"
kill "$(cat "$ART/tls.pid")" 2>/dev/null

step "11 memory under the P4 budget (110 MB RSS)"
RSS=$(ps -o rss= -p "$(cat "$ART/server.pid")" | tr -d ' ')
RSS_MB=$((RSS / 1024))
if [ "$RSS_MB" -le 110 ]; then pass "rss ${RSS_MB} MB"; else bad "rss ${RSS_MB} MB > 110 MB"; fi

step "12 single writer still enforced"
OUT=$(PORT=$((PORT + 1)) DATA_DIR="$DATA" HOST_LOG_REQUESTS=0 bun --env-file=.env.local build/server.js 2>&1 || true)
case "$OUT" in
  *"already in use"*) pass "second writer refused" ;;
  *) echo "$OUT" | tail -3; bad "second writer was not refused" ;;
esac

step "13 /health: JSON facts, token gate, strict signalling"
BODY=$(curl -s "$BASE/health.json")
for key in users sessions nodes changes seq objects storage disk websockets cron checks status; do
  printf '%s' "$BODY" | grep -q "\"$key\"" && pass "/health.json has $key" || bad "/health.json is missing $key"
done
HTML=$(curl -s -o /dev/null -w '%{http_code} %{content_type}' "$BASE/health")
case "$HTML" in
  200\ text/html*) pass "/health renders html" ;;
  *) bad "/health answered $HTML" ;;
esac
# Default answer must stay 200 even when a check fails: Restart=always would
# otherwise kill a service that is still serving. ?strict=1 is the prober knob.
PLAIN=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/health.json")
STRICT=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/health.json?strict=1")
[ "$PLAIN" = 200 ] && pass "plain health 200 (strict $STRICT)" || bad "plain health $PLAIN"
case "$STRICT" in 200|503) pass "strict health 200|503" ;; *) bad "strict health $STRICT" ;; esac

# Step 7 wrote a backup and there is a user, so the backup check must be green
# and count the file. (This is the assertion that once caught /health walking
# one directory level while the R2 shim writes two: data/backups/backups/<do>/.)
SEEN=$(printf '%s' "$BODY" | bun -e 'const d = JSON.parse(await Bun.stdin.text()); console.log(`${d.backups.count} ${d.checks.find((c) => c.name === "backup").ok}`)')
COUNT=${SEEN% *}; BACKUP_OK=${SEEN#* }
[ "$COUNT" -ge 1 ] && pass "health counts $COUNT backup(s)" || bad "health counts $COUNT backup(s), expected >= 1"
[ "$BACKUP_OK" = true ] && pass "health backup check green" || bad "health backup check red"

stop_server
echo
if [ "$FAILED" = 0 ]; then echo "P4 VERIFY: ALL PASS (artifacts in $ART)"; else echo "P4 VERIFY: FAILURES PRESENT (see $ART)"; fi
exit "$FAILED"
