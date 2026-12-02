#!/usr/bin/env bash
# Long-run memory soak: start the server, sample RSS + health every N seconds,
# append to a CSV. This is the P4 "run 7 days under 110 MB" instrument — it does
# not decide anything, tools/soak-report.sh does.
#
# Usage (from the repo root):
#   nohup bash tools/soak.sh > /tmp/soak.log 2>&1 &
#   DAYS=7 INTERVAL=300 bash tools/soak.sh     # defaults
#   SERVICE=dotflowy bash tools/soak.sh        # watch a systemd unit, do not
#                                             # start/stop anything
#
# Artifacts: $ART (default /tmp/dotflowy-soak): soak.csv, server.log, server.pid
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
PORT=${PORT:-$(grep -E '^PORT=' .env.local 2>/dev/null | cut -d= -f2 | tr -d '"' || true)}
PORT=${PORT:-8787}
# Follow the checkout's own TLS setting: a self-signed certificate on 127.0.0.1
# needs -k, and a plain-http probe against an https listener returns 000.
TLS_FILE=$(grep -E '^TLS_CERT=' .env.local 2>/dev/null | cut -d= -f2- | tr -d '"' || true)
if [ -n "$TLS_FILE" ] && [ -f "$TLS_FILE" ]; then
  BASE=${BASE:-https://127.0.0.1:$PORT}
  CURL="curl -sk"
else
  BASE=${BASE:-http://127.0.0.1:$PORT}
  CURL="curl -s"
fi
DAYS=${DAYS:-7}
INTERVAL=${INTERVAL:-300}
ART=${ART:-/tmp/dotflowy-soak}
CSV="$ART/soak.csv"
mkdir -p "$ART"

note() { printf '[soak] %s %s\n' "$(date -u +%FT%TZ)" "$*"; }

start() {
  HOST_LOG_REQUESTS=0 nohup bun --env-file=.env.local build/server.js >> "$ART/server.log" 2>&1 &
  echo $! > "$ART/server.pid"
  for _ in $(seq 1 60); do
    sleep 0.2
    [ "$($CURL -o /dev/null -w '%{http_code}' "$BASE/api/auth-config")" = 200 ] && return 0
  done
  return 1
}

stop() {
  [ -f "$ART/server.pid" ] && kill "$(cat "$ART/server.pid")" 2>/dev/null
}

if [ ! -f "$CSV" ]; then
  echo "timestamp,rss_kb,http_code,uptime_s" > "$CSV"
fi

note "starting; port=$PORT days=$DAYS interval=${INTERVAL}s csv=$CSV service=${SERVICE:-none}"
if [ -z "${SERVICE:-}" ]; then
  start || { note "server did not come up"; exit 1; }
else
  echo "$(systemctl show -p MainPID --value "$SERVICE")" > "$ART/server.pid"
fi

END=$(( $(date +%s) + DAYS * 86400 ))
while [ "$(date +%s)" -lt "$END" ]; do
  if [ -n "${SERVICE:-}" ]; then
    PID=$(systemctl show -p MainPID --value "$SERVICE")
    if [ "$PID" != "$(cat "$ART/server.pid")" ]; then
      note "pid changed $(cat "$ART/server.pid") -> $PID (systemd restart?)"
      echo "$PID" > "$ART/server.pid"
    fi
  else
    PID=$(cat "$ART/server.pid")
    if ! kill -0 "$PID" 2>/dev/null; then
      note "server died; restarting"
      start || note "restart failed"
      PID=$(cat "$ART/server.pid")
    fi
  fi
  RSS=$(ps -o rss= -p "$PID" 2>/dev/null | tr -d ' ')
  CODE=$($CURL -o /dev/null -w '%{http_code}' --max-time 5 "$BASE/api/auth-config")
  UP=$(ps -o etimes= -p "$PID" 2>/dev/null | tr -d ' ')
  echo "$(date -u +%FT%TZ),${RSS:-0},${CODE:-000},${UP:-0}" >> "$CSV"
  sleep "$INTERVAL"
done

note "window finished; stopping server"
[ -z "${SERVICE:-}" ] && stop
bash tools/soak-report.sh "$CSV"
