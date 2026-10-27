#!/usr/bin/env bash
# Starts the server in the background each time the codespace starts. Log: /tmp/cuetrack-server.log
set -euo pipefail
cd "$(dirname "$0")/.."
TOKEN_FILE=.devcontainer/api-token
if [ ! -f "$TOKEN_FILE" ]; then
  head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$TOKEN_FILE"
fi
pkill -f "node apps/server/src/index.ts" 2>/dev/null || true
API_TOKEN="$(cat "$TOKEN_FILE")" nohup node apps/server/src/index.ts > /tmp/cuetrack-server.log 2>&1 &
echo "Cuetrack server starting on port 3000 (log: /tmp/cuetrack-server.log). API token: $TOKEN_FILE"
