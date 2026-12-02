#!/usr/bin/env bash
# P2 criterion (2): the self-hosted host and the workerd reference must answer
# the same requests the same way, and end up with the same schema.
#
#   bash tools/parity.sh
#
# Reference: `wrangler dev --config wrangler.runtime.jsonc --no-bundle` runs the
# shipped worker bundle on the real workerd runtime with local D1 + DO storage.
# Self-hosted: `build/server.js` from `bun host/build.ts`.
#
# Neither runtime can send mail, so each account is verified directly in its own
# database (`tools/verify-email.ts`) between the signup pass and the rest.
#
# Artifacts: $ART (default /tmp/parity-<pid>) with ref.json / self.json /
# ref-schema.json / self-schema.json and the two server logs.
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
ART=${ART:-/tmp/parity-$$}
REF_PORT=${REF_PORT:-8788}
SELF_PORT=${SELF_PORT:-8789}
REF_BASE="http://localhost:$REF_PORT"
SELF_BASE="http://localhost:$SELF_PORT"
EMAIL="parity+$$@example.com"
PASSWORD='Passw0rd!parity-long'
FAILED=0
mkdir -p "$ART"
step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
bad() { echo "FAIL: $*"; FAILED=1; }

INVITE=$(sed -n 's/^INVITE_CODES=//p' .dev.vars | head -1 | cut -d, -f1)
SECRET=$(sed -n 's/^BETTER_AUTH_SECRET=//p' .dev.vars | head -1)
INVITE=${INVITE:-smoke-test}

wait_up() {
  for _ in $(seq 1 150); do
    sleep 0.2
    [ "$(curl -s -o /dev/null -w '%{http_code}' "$1/api/auth-config")" = 200 ] && return 0
  done
  return 1
}

cleanup() {
  [ -f "$ART/ref.pid" ] && kill "$(cat "$ART/ref.pid")" 2>/dev/null
  [ -f "$ART/self.pid" ] && kill "$(cat "$ART/self.pid")" 2>/dev/null
  pkill -P "$(cat "$ART/ref.pid" 2>/dev/null)" 2>/dev/null
  true
}
trap cleanup EXIT

step "0 build self-hosted server"
rm -rf "$ART/refstate" "$ART/selfdata"
bun host/build.ts || exit 1

step "1 start reference (workerd) on $REF_BASE"
./node_modules/.bin/wrangler d1 migrations apply dotflowy-db --local \
  --persist-to "$ART/refstate" > "$ART/ref-migrate.log" 2>&1 || bad "reference migrations failed"
nohup ./node_modules/.bin/wrangler dev --config wrangler.runtime.jsonc --no-bundle \
  --port "$REF_PORT" --ip 127.0.0.1 --persist-to "$ART/refstate" \
  --var "BETTER_AUTH_URL:$REF_BASE" > "$ART/ref.log" 2>&1 &
echo $! > "$ART/ref.pid"
wait_up "$REF_BASE" || bad "reference did not come up"

step "2 start self-hosted on $SELF_BASE"
cat > "$ART/self.env" <<ENV
BETTER_AUTH_SECRET=$SECRET
BETTER_AUTH_URL=$SELF_BASE
INVITE_CODES=$INVITE
PORT=$SELF_PORT
DATA_DIR=$ART/selfdata
TLS_CERT=$ART/no-tls.pem
TLS_KEY=$ART/no-tls.pem
HOST_LOCALE=
FEEDBACK_REPLY_MODE=disabled
TURNSTILE_SITE_KEY=
ENV
nohup bun --env-file="$ART/self.env" build/server.js > "$ART/self.log" 2>&1 &
echo $! > "$ART/self.pid"
wait_up "$SELF_BASE" || bad "self-hosted server did not come up"

step "3 signup on both"
BASE="$REF_BASE" MODE=signup EMAIL="$EMAIL" PASSWORD="$PASSWORD" INVITE="$INVITE" \
  bun tools/parity-scenario.ts > "$ART/ref-signup.json" 2> "$ART/ref-signup.err" \
  || bad "reference signup failed"
BASE="$SELF_BASE" MODE=signup EMAIL="$EMAIL" PASSWORD="$PASSWORD" INVITE="$INVITE" \
  bun tools/parity-scenario.ts > "$ART/self-signup.json" 2> "$ART/self-signup.err" \
  || bad "self-hosted signup failed"
grep -q '"status": 200' "$ART/ref-signup.json" || bad "reference signup returned non-200"
grep -q '"status": 200' "$ART/self-signup.json" || bad "self-hosted signup returned non-200"

step "4 verify the address in each database"
REF_DB=$(find "$ART/refstate" -path '*d1*' -name '*.sqlite' ! -name metadata.sqlite | head -1)
echo "reference db: $REF_DB"
bun tools/verify-email.ts "$REF_DB" "$EMAIL" || bad "reference verify failed"
bun tools/verify-email.ts "$ART/selfdata/app.db" "$EMAIL" || bad "self-hosted verify failed"

step "5 run the scenario on both"
BASE="$REF_BASE" MODE=main EMAIL="$EMAIL" PASSWORD="$PASSWORD" \
  bun tools/parity-scenario.ts > "$ART/ref.json" 2> "$ART/ref.err" || bad "reference scenario failed"
BASE="$SELF_BASE" MODE=main EMAIL="$EMAIL" PASSWORD="$PASSWORD" \
  bun tools/parity-scenario.ts > "$ART/self.json" 2> "$ART/self.err" || bad "self-hosted scenario failed"
grep -q '"status": 200' "$ART/ref.json" || bad "reference scenario had non-200"

step "6 diff responses"
if diff -u "$ART/ref.json" "$ART/self.json" > "$ART/diff.txt"; then
  echo "PASS (responses identical after normalizing ids, timestamps, origin)"
else
  bad "responses differ"
  head -80 "$ART/diff.txt"
fi

step "7 diff application schema (D1 vs app.db)"
REF_SHAPE="$ART/ref-schema.json"
SELF_SHAPE="$ART/self-schema.json"
bun tools/schema-shape.ts "$REF_DB" > "$REF_SHAPE"
bun tools/schema-shape.ts "$ART/selfdata/app.db" > "$SELF_SHAPE"
if diff -u "$REF_SHAPE" "$SELF_SHAPE" > "$ART/schema-diff.txt"; then
  echo "PASS (same tables, columns, types, defaults and indexes)"
  echo "tables compared: $(grep -c '"columns"' "$REF_SHAPE")"
else
  bad "application schema differs"
  head -80 "$ART/schema-diff.txt"
fi

step "8 diff Durable Object schema"
REF_DO=$(find "$ART/refstate" -path '*UserOutlineDO*' -name '*.sqlite' ! -name metadata.sqlite | head -1)
shopt -s nullglob
SELF_DO=("$ART"/selfdata/dos/UserOutlineDO/*.db)
shopt -u nullglob
echo "reference DO: $REF_DO"
echo "self-hosted DO: ${SELF_DO[0]:-missing}"
if [ -n "$REF_DO" ] && [ ${#SELF_DO[@]} -gt 0 ]; then
  bun tools/schema-shape.ts "$REF_DO" > "$ART/ref-do.json"
  bun tools/schema-shape.ts "${SELF_DO[@]}" > "$ART/self-do.json"
  if diff -u "$ART/ref-do.json" "$ART/self-do.json" > "$ART/do-diff.txt"; then
    echo "PASS (DO tables match)"
    echo "DO tables compared: $(grep -c '"columns"' "$ART/ref-do.json")"
  else
    bad "DO schema differs"
    head -60 "$ART/do-diff.txt"
  fi
else
  bad "missing DO database on one side"
fi

step "result"
echo "artifacts: $ART"
[ "$FAILED" = 0 ] && echo "PARITY: ALL PASS" || echo "PARITY: DIFFERENCES FOUND"
exit "$FAILED"
