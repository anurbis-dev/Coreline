#!/usr/bin/env bash
# Starts the server in the background each time the codespace starts. Log: /tmp/coreline-server.log
# On the first start it creates the administrator; the password is saved in .devcontainer/admin-password.
set -euo pipefail
cd "$(dirname "$0")/.."
# After a pull that changed packages (the rename to @coreline/* in ADR-0035, for one), refresh node_modules first:
# the server and the admin helper below import them.
if [ ! -d node_modules/@coreline/shared ] || [ package-lock.json -nt node_modules/.package-lock.json ]; then
  npm install --no-audit --no-fund
fi
# Codespaces secrets are not in the environment of a Compose-based container; Codespaces writes them to this file.
# Only the storage variables are taken, as data (the file is never executed), and variables already set win.
SECRETS_FILE=/workspaces/.codespaces/shared/.env
if [ -f "$SECRETS_FILE" ]; then
  while IFS='=' read -r name value; do
    if [[ "$name" =~ ^(STORAGE|S3_[A-Z_]+)$ ]] && [ -z "${!name+x}" ]; then export "$name=$value"; fi
  done < "$SECRETS_FILE"
fi
PASSWORD_FILE=.devcontainer/admin-password
if [ ! -f "$PASSWORD_FILE" ]; then
  node apps/server/src/auth/create-admin-cli.ts admin --if-none | sed -n 's/.*password: \([^ ]*\)$/\1/p' > "$PASSWORD_FILE"
fi
pkill -f "node apps/server/src/index.ts" 2>/dev/null || true
pkill -f "node apps/worker/src/main.ts" 2>/dev/null || true
mkdir -p "$FILES_ROOT"
# S3_BUCKET alone switches to S3 storage, and objects go under codespaces/ so this disposable database never shares
# keys with a real server's files in the same bucket.
if [ -n "${S3_BUCKET:-}" ]; then
  export STORAGE="${STORAGE:-s3}" S3_REGION="${S3_REGION:-auto}" S3_PREFIX="${S3_PREFIX-codespaces/}"
fi
STORAGE_INFO="${STORAGE:-disk}"
if [ "$STORAGE_INFO" = s3 ]; then STORAGE_INFO="s3 (bucket $S3_BUCKET, prefix '${S3_PREFIX:-}')"; fi
# setsid: Codespaces ends the whole process group when this lifecycle command exits, which nohup does not survive.
setsid nohup node apps/server/src/index.ts > /tmp/coreline-server.log 2>&1 < /dev/null &
# The media worker needs ffmpeg; the codespace installs it on creation.
if command -v ffmpeg >/dev/null; then setsid nohup node apps/worker/src/main.ts > /tmp/coreline-worker.log 2>&1 < /dev/null & fi
for _ in $(seq 1 30); do
  if curl -fs -o /dev/null "http://127.0.0.1:${PORT:-3000}/health"; then break; fi
  sleep 1
done
if ! curl -fs -o /dev/null "http://127.0.0.1:${PORT:-3000}/health"; then
  echo "Coreline server did not start; last lines of /tmp/coreline-server.log:" >&2
  tail -20 /tmp/coreline-server.log >&2
  exit 1
fi
echo "Coreline server running on port ${PORT:-3000} (log: /tmp/coreline-server.log). Sign in as admin, password in $PASSWORD_FILE"
echo "File storage: $STORAGE_INFO"
