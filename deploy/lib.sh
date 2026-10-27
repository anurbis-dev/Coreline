# Shared helpers for install.sh, backup.sh, restore.sh. Sourced, not executed.
# CUETRACK_INSTANCE selects the Compose project; several instances can live on one machine.

set -euo pipefail

DEPLOY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTANCE="${CUETRACK_INSTANCE:-cuetrack}"
if [ "$INSTANCE" = "cuetrack" ]; then ENV_FILE="$DEPLOY_DIR/.env"; else ENV_FILE="$DEPLOY_DIR/.env.$INSTANCE"; fi

log() { printf '[cuetrack] %s\n' "$*" >&2; }
die() { log "error: $*"; exit 1; }

compose() {
  docker compose -p "$INSTANCE" -f "$DEPLOY_DIR/docker-compose.yml" --env-file "$ENV_FILE" "$@"
}

require_docker() {
  command -v docker >/dev/null || die "Docker is not installed. See https://docs.docker.com/engine/install/"
  docker compose version >/dev/null 2>&1 || die "Docker Compose v2 is not available"
  docker info >/dev/null 2>&1 || die "Docker daemon is not running or this user cannot use it"
}

require_installed() {
  [ -f "$ENV_FILE" ] || die "instance '$INSTANCE' is not installed (missing $ENV_FILE); run deploy/install.sh first"
}

port() { grep '^CUETRACK_PORT=' "$ENV_FILE" | cut -d= -f2; }

wait_healthy() {
  local url="http://127.0.0.1:$(port)/health"
  for _ in $(seq 1 60); do
    if curl -fsS "$url" >/dev/null 2>&1; then log "server is healthy at $url"; return 0; fi
    sleep 2
  done
  compose logs --tail 50 server >&2 || true
  die "server did not become healthy at $url"
}

# Runs a command in a throwaway container that mounts the volumes of a service container.
with_volumes_of() {
  local service="$1"; shift
  local id
  id="$(compose ps -aq "$service")"
  [ -n "$id" ] || die "service $service has no container"
  docker run --rm -i --volumes-from "$id" postgres:17 "$@"
}
