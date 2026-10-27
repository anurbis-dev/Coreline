#!/usr/bin/env bash
# Starts the server in the background each time the codespace starts. Log: /tmp/cuetrack-server.log
# On the first start it creates the administrator; the password is saved in .devcontainer/admin-password.
set -euo pipefail
cd "$(dirname "$0")/.."
PASSWORD_FILE=.devcontainer/admin-password
if [ ! -f "$PASSWORD_FILE" ]; then
  node apps/server/src/auth/create-admin-cli.ts admin --if-none | sed -n 's/.*password: \([^ ]*\)$/\1/p' > "$PASSWORD_FILE"
fi
pkill -f "node apps/server/src/index.ts" 2>/dev/null || true
pkill -f "node apps/worker/src/main.ts" 2>/dev/null || true
mkdir -p "$FILES_ROOT"
nohup node apps/server/src/index.ts > /tmp/cuetrack-server.log 2>&1 &
# The media worker needs ffmpeg; the codespace installs it on creation.
if command -v ffmpeg >/dev/null; then nohup node apps/worker/src/main.ts > /tmp/cuetrack-worker.log 2>&1 & fi
echo "Cuetrack server starting on port 3000 (log: /tmp/cuetrack-server.log). Sign in as admin, password in $PASSWORD_FILE"
