#!/usr/bin/env bash
# Replaces this instance's database and files with the contents of a backup archive.
# Usage: deploy/restore.sh <archive.tar> --yes
source "$(dirname "$0")/lib.sh"
require_docker
require_installed

ARCHIVE="${1:-}"
[ -f "$ARCHIVE" ] || die "usage: deploy/restore.sh <archive.tar> --yes"
[ "${2:-}" = "--yes" ] || die "restore replaces all data of instance '$INSTANCE'; pass --yes to confirm"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
tar -C "$WORK" -xf "$ARCHIVE"
grep -q '"format": 1' "$WORK/manifest.json" || die "unsupported or missing manifest in $ARCHIVE"

log "safety backup of the current data before replacing it"
"$DEPLOY_DIR/backup.sh" >/dev/null

log "stopping server"
compose stop server worker

log "restoring database"
compose exec -T postgres psql -U cuetrack -d postgres -v ON_ERROR_STOP=1 -q \
  -c "DROP DATABASE IF EXISTS cuetrack WITH (FORCE)" -c "CREATE DATABASE cuetrack"
compose exec -T postgres pg_restore -U cuetrack -d cuetrack --no-owner --exit-on-error < "$WORK/database.dump"

log "restoring files"
with_volumes_of server sh -c 'find /data/files -mindepth 1 -delete && tar -C /data/files -xzf -' < "$WORK/files.tar.gz"

compose up -d
wait_healthy
log "restored $ARCHIVE into instance '$INSTANCE'"
