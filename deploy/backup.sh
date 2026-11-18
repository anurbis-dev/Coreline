#!/usr/bin/env bash
# Writes one archive with the database and all stored files. The server keeps running.
# Usage: deploy/backup.sh [output-dir]   (default: deploy/backups)
source "$(dirname "$0")/lib.sh"
require_docker
require_installed

OUT_DIR="${1:-$DEPLOY_DIR/backups}"
mkdir -p "$OUT_DIR"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

log "dumping database"
compose exec -T postgres pg_dump -U cuetrack -d cuetrack --format=custom > "$WORK/database.dump"

log "archiving files"
with_volumes_of server tar -C /data/files -czf - . > "$WORK/files.tar.gz"

cat > "$WORK/manifest.json" <<JSON
{ "format": 1, "created_at": "$STAMP", "instance": "$INSTANCE", "parts": ["database.dump", "files.tar.gz"] }
JSON

ARCHIVE="$OUT_DIR/coreline-backup-$STAMP.tar"
tar -C "$WORK" -cf "$ARCHIVE" manifest.json database.dump files.tar.gz
log "backup written: $ARCHIVE ($(du -h "$ARCHIVE" | cut -f1))"
echo "$ARCHIVE"
