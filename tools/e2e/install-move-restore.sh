#!/usr/bin/env bash
# End-to-end check of the "move to another server" scenario on one machine:
# install instance A, add data and files, back up, install a fresh instance B, restore, verify, clean up.
# Usage: tools/e2e/install-move-restore.sh   (needs Docker; takes a few minutes on first build)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
A=cuetrack-e2e-a
B=cuetrack-e2e-b
OUT="$(mktemp -d)"

cleanup() {
  for i in $A $B; do
    docker compose -p "$i" -f "$ROOT/deploy/docker-compose.yml" --env-file "$ROOT/deploy/.env.$i" down -v --remove-orphans >/dev/null 2>&1 || true
    rm -f "$ROOT/deploy/.env.$i"
  done
  rm -rf "$OUT"
}
trap cleanup EXIT
cleanup

c() { local i="$1"; shift; docker compose -p "$i" -f "$ROOT/deploy/docker-compose.yml" --env-file "$ROOT/deploy/.env.$i" "$@"; }
check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected '$3', got '$2'"; exit 1; fi; }

echo "== install A"
CUETRACK_INSTANCE=$A "$ROOT/deploy/install.sh" --port 3101
c $A exec -T postgres psql -U cuetrack -d cuetrack -q -c "CREATE TABLE e2e (id int, note text); INSERT INTO e2e SELECT i, 'row ' || i FROM generate_series(1, 1000) i"
c $A exec -T server sh -c 'mkdir -p /data/files/shots && echo "plate v001" > /data/files/shots/sh010.txt'

echo "== backup A"
ARCHIVE="$(CUETRACK_INSTANCE=$A "$ROOT/deploy/backup.sh" "$OUT")"

echo "== install B and restore"
CUETRACK_INSTANCE=$B "$ROOT/deploy/install.sh" --port 3102
CUETRACK_INSTANCE=$B "$ROOT/deploy/restore.sh" "$ARCHIVE" --yes

echo "== update B in place (re-run install)"
CUETRACK_INSTANCE=$B "$ROOT/deploy/install.sh"

echo "== verify B"
check "rows restored" "$(c $B exec -T postgres psql -U cuetrack -d cuetrack -tAc 'SELECT count(*) FROM e2e')" "1000"
check "server file restored" "$(c $B exec -T server cat /data/files/shots/sh010.txt)" "plate v001"
check "server file writable by server" "$(c $B exec -T server sh -c 'touch /data/files/w && echo yes')" "yes"
check "health" "$(curl -fsS http://127.0.0.1:3102/health | grep -o '"database":"ok"')" '"database":"ok"'
TOKEN="$(grep '^API_TOKEN=' "$ROOT/deploy/.env.$B" | cut -d= -f2)"
check "api refuses requests without the token" "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3102/api/schema)" "401"
check "api answers with the token" "$(curl -fsS -H "Authorization: Bearer $TOKEN" http://127.0.0.1:3102/api/schema | grep -o '"key":"project"' | head -1)" '"key":"project"'
check "secrets differ between servers" "$(cmp -s "$ROOT/deploy/.env.$A" "$ROOT/deploy/.env.$B" && echo same || echo differ)" "differ"
check "backups before restore and before update" "$(ls "$ROOT/deploy/backups" | grep -c . || true)" "2"
check "migrations applied" "$(c $B exec -T postgres psql -U cuetrack -d cuetrack -tAc 'SELECT count(*) > 0 FROM schema_migrations')" "t"
check "built-in project type exists" "$(c $B exec -T postgres psql -U cuetrack -d cuetrack -tAc "SELECT key FROM entity_types WHERE key = 'project'")" "project"
rm -rf "$ROOT/deploy/backups"
echo "== all checks passed"
