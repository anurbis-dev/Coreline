#!/usr/bin/env bash
# End-to-end check of the "move to another server" scenario on one machine:
# install instance A, add data and files, back up, install a fresh instance B, restore, verify, clean up.
# Usage: tools/e2e/install-move-restore.sh   (needs Docker; takes a few minutes on first build)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
A=coreline-e2e-a
B=coreline-e2e-b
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
INSTALL_LOG="$(CORELINE_INSTANCE=$A "$ROOT/deploy/install.sh" --port 3101 | tee /dev/stderr)"
ADMIN_PASSWORD="$(echo "$INSTALL_LOG" | sed -n 's/.*password: \([^ ]*\)$/\1/p')"
c $A exec -T postgres psql -U cuetrack -d cuetrack -q -c "CREATE TABLE e2e (id int, note text); INSERT INTO e2e SELECT i, 'row ' || i FROM generate_series(1, 1000) i"
c $A exec -T server sh -c 'mkdir -p /data/files/shots && echo "plate v001" > /data/files/shots/sh010.txt'

echo "== backup A"
ARCHIVE="$(CORELINE_INSTANCE=$A "$ROOT/deploy/backup.sh" "$OUT")"

echo "== install B and restore"
CORELINE_INSTANCE=$B "$ROOT/deploy/install.sh" --port 3102
CORELINE_INSTANCE=$B "$ROOT/deploy/restore.sh" "$ARCHIVE" --yes

echo "== update B in place (re-run install)"
CORELINE_INSTANCE=$B "$ROOT/deploy/install.sh"

echo "== verify B"
check "rows restored" "$(c $B exec -T postgres psql -U cuetrack -d cuetrack -tAc 'SELECT count(*) FROM e2e')" "1000"
check "server file restored" "$(c $B exec -T server cat /data/files/shots/sh010.txt)" "plate v001"
check "server file writable by server" "$(c $B exec -T server sh -c 'touch /data/files/w && echo yes')" "yes"
check "health" "$(curl -fsS http://127.0.0.1:3102/health | grep -o '"database":"ok"')" '"database":"ok"'
check "api refuses anonymous requests" "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3102/api/schema)" "401"
# The restored database carries A's users, so A's administrator signs in on B.
JAR="$OUT/cookies"
check "admin from A signs in on B" "$(curl -s -o /dev/null -w '%{http_code}' -c "$JAR" -H 'content-type: application/json' -d "{\"login\":\"admin\",\"password\":\"$ADMIN_PASSWORD\"}" http://127.0.0.1:3102/api/auth/login)" "200"
check "api answers with the session cookie" "$(curl -fsS -b "$JAR" http://127.0.0.1:3102/api/schema | grep -o '"key":"project"' | head -1)" '"key":"project"'
# Media: upload a generated video on B, the worker container processes it into web, poster, and scrub renditions.
c $B exec -T worker ffmpeg -v error -y -f lavfi -i testsrc2=size=320x240:rate=25:duration=2 -c:v libx264 -pix_fmt yuv420p /tmp/clip.mp4
c $B exec -T worker cat /tmp/clip.mp4 > "$OUT/clip.mp4"
SIZE="$(wc -c < "$OUT/clip.mp4" | tr -d ' ')"
UPLOAD_ID="$(curl -fsS -b "$JAR" -H 'content-type: application/json' -d "{\"name\":\"clip.mp4\",\"size\":$SIZE,\"mime\":\"video/mp4\"}" http://127.0.0.1:3102/api/uploads | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')"
curl -fsS -b "$JAR" -X PUT -H 'content-type: application/octet-stream' -H "content-range: bytes 0-$((SIZE - 1))/$SIZE" --data-binary @"$OUT/clip.mp4" "http://127.0.0.1:3102/api/uploads/$UPLOAD_ID" >/dev/null
FILE_ID="$(curl -fsS -b "$JAR" -X POST -H 'content-type: application/json' -d '{}' "http://127.0.0.1:3102/api/uploads/$UPLOAD_ID/complete" | sed -n 's/^{"id":\([0-9]*\).*/\1/p')"
STATUS=processing
for _ in $(seq 1 60); do
  STATUS="$(curl -fsS -b "$JAR" "http://127.0.0.1:3102/api/files/$FILE_ID" | sed -n 's/.*"status":"\([a-z]*\)".*/\1/p')"
  [ "$STATUS" = processing ] || break
  sleep 2
done
check "media worker processed the upload" "$STATUS" "ready"
check "renditions exist" "$(curl -fsS -b "$JAR" "http://127.0.0.1:3102/api/files/$FILE_ID" | grep -o '"poster":"[^"]*"' | grep -c . )" "1"

check "secrets differ between servers" "$(cmp -s "$ROOT/deploy/.env.$A" "$ROOT/deploy/.env.$B" && echo same || echo differ)" "differ"
check "backups before restore and before update" "$(ls "$ROOT/deploy/backups" | grep -c . || true)" "2"
check "migrations applied" "$(c $B exec -T postgres psql -U cuetrack -d cuetrack -tAc 'SELECT count(*) > 0 FROM schema_migrations')" "t"
check "built-in project type exists" "$(c $B exec -T postgres psql -U cuetrack -d cuetrack -tAc "SELECT key FROM entity_types WHERE key = 'project'")" "project"
rm -rf "$ROOT/deploy/backups"
echo "== all checks passed"
