#!/usr/bin/env bash
# P1 acceptance probe: auth-config -> signup -> verify -> signin -> nodes CRUD.
#
# Usage:
#   bash tools/probe-p1.sh              # against http://127.0.0.1:$PORT
#   BASE=https://host:8787 bash tools/probe-p1.sh
#
# Reads SIGNUP_OPEN from .env.local (invite codes are retired) and flips
# emailVerified in data/app.db (the self-host shortcut for a fresh signup —
# there is no mailer).
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
PORT=$(grep -E '^PORT=' "$ROOT/.env.local" 2>/dev/null | cut -d= -f2 | tr -d '"' || true)
BASE=${BASE:-http://127.0.0.1:${PORT:-8787}}
JAR=$(mktemp -t p1-cookies.XXXXXX)
OUT=$(mktemp -t p1-body.XXXXXX)
EMAIL="probe+$(date +%s)@example.com"
PASS='Passw0rd!probe-long'
DB=${DB:-$ROOT/data/app.db}
OPEN=${SIGNUP_OPEN:-$(grep -E '^SIGNUP_OPEN=' "$ROOT/.env.local" 2>/dev/null | cut -d= -f2- | tr -d '"' || true)}
FAILED=0
say() { printf '\n== %s ==\n' "$*"; }
code() { curl -s -o "$OUT" -w '%{http_code}' "$@"; }
check() { [ "$1" = "$2" ] && echo "PASS ($1)" || { echo "FAIL (got $1, want $2)"; FAILED=1; }; }

say "1 auth-config"
C=$(code "$BASE/api/auth-config"); echo "$C $(head -c 200 "$OUT")"; check "$C" 200
if [ "$OPEN" != "true" ]; then
  echo "FAIL (this server needs SIGNUP_OPEN=true: signups are closed without it)"
  rm -f "$JAR" "$OUT"
  exit 1
fi

say "2 sign-up (open signup)"
C=$(code -X POST "$BASE/api/auth/sign-up/email" -H 'content-type: application/json' \
  --data "{\"email\":\"$EMAIL\",\"password\":\"$PASS\",\"name\":\"P1 Probe\"}")
echo "$C $(head -c 200 "$OUT")"; check "$C" 200

say "3 mark email verified (self-host shortcut)"
DB="$DB" EMAIL="$EMAIL" bun -e '
import { Database } from "bun:sqlite";
const db = new Database(process.env.DB);
const r = db.prepare("UPDATE user SET emailVerified = 1 WHERE email = ?").run(process.env.EMAIL);
console.log("rows updated", r.changes);
if (r.changes !== 1) process.exit(1);
' || FAILED=1

say "4 sign-in"
C=$(code -c "$JAR" -X POST "$BASE/api/auth/sign-in/email" -H 'content-type: application/json' \
  --data "{\"email\":\"$EMAIL\",\"password\":\"$PASS\"}")
echo "$C $(head -c 160 "$OUT")"; check "$C" 200
grep -q session "$JAR" && echo "PASS (session cookie)" || { echo "FAIL (no session cookie)"; FAILED=1; }

say "5 GET /api/nodes (empty)"
C=$(code -b "$JAR" "$BASE/api/nodes"); echo "$C $(head -c 200 "$OUT")"; check "$C" 200

say "6 POST insert op"
NODE='{"id":"p1probe","parentId":null,"prevSiblingId":null,"text":"hello from p1","isTask":false,"completed":false,"collapsed":false,"bookmarkedAt":null,"locked":false,"mirrorOf":null,"createdAt":1,"updatedAt":1,"origin":null,"kind":null}'
C=$(code -b "$JAR" -X POST "$BASE/api/nodes" -H 'content-type: application/json' \
  --data "{\"ops\":[{\"op\":\"insert\",\"value\":$NODE}],\"clientId\":\"p1-probe\"}")
echo "$C $(head -c 200 "$OUT")"; check "$C" 200

say "7 GET /api/nodes (after write)"
C=$(code -b "$JAR" "$BASE/api/nodes"); echo "$C $(head -c 200 "$OUT")"; check "$C" 200
grep -q p1probe "$OUT" && echo "PASS (node round-tripped)" || { echo "FAIL (node missing)"; FAILED=1; }

say "8 POST delete op"
C=$(code -b "$JAR" -X POST "$BASE/api/nodes" -H 'content-type: application/json' \
  --data '{"ops":[{"op":"delete","key":"p1probe"}],"clientId":"p1-probe"}')
echo "$C $(head -c 200 "$OUT")"; check "$C" 200

say "9 GET /api/nodes (after delete)"
C=$(code -b "$JAR" "$BASE/api/nodes"); echo "$C $(head -c 200 "$OUT")"; check "$C" 200
grep -q p1probe "$OUT" && { echo "FAIL (node still present)"; FAILED=1; } || echo "PASS (node gone)"

say "result"
if [ -n "${CREDS_FILE:-}" ]; then
  printf '%s\n%s\n' "$EMAIL" "$PASS" > "$CREDS_FILE"
  echo "credentials written to $CREDS_FILE"
fi
[ "$FAILED" = 0 ] && echo "ALL PASS" || echo "FAILURES PRESENT"
rm -f "$JAR" "$OUT"
exit "$FAILED"
