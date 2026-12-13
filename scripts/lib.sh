# shellcheck shell=bash
# Shared helpers, sourced by the other scripts.

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
export ROOT
SETTINGS_FILE="$ROOT/.llm-kali-mcp.conf"   # written by setup.sh, plain KEY=value lines

log()  { printf '==> %s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die()  { printf 'error: %s\n' "$*" >&2; exit 1; }

# A dedicated rootless daemon (scripts/install-rootless-docker.sh) records its socket here.
load_docker_host() {
  if [ -z "${DOCKER_HOST:-}" ] && [ -f "$ROOT/.docker-host" ]; then
    DOCKER_HOST=$(cat "$ROOT/.docker-host")
    export DOCKER_HOST
  fi
}

# Defaults, then the saved settings, then export what docker compose reads.
load_settings() {
  KALI_PROFILE=headless
  KALI_MCP_ENABLE_SHELL=0
  JUICE_PORT=3000
  EGRESS=1
  if [ -f "$SETTINGS_FILE" ]; then
    # shellcheck disable=SC1090
    . "$SETTINGS_FILE"
  fi
  if [ "$EGRESS" = 1 ]; then
    COMPOSE_FILE="$ROOT/compose.yaml:$ROOT/compose.egress.yaml"
  else
    COMPOSE_FILE="$ROOT/compose.yaml"
  fi
  export KALI_PROFILE KALI_MCP_ENABLE_SHELL JUICE_PORT EGRESS COMPOSE_FILE
}

save_settings() {
  cat > "$SETTINGS_FILE" <<EOF
KALI_PROFILE=$KALI_PROFILE
KALI_MCP_ENABLE_SHELL=$KALI_MCP_ENABLE_SHELL
JUICE_PORT=$JUICE_PORT
EGRESS=$EGRESS
EOF
}

# docker compose bound to this repository and the saved settings.
dc() { docker compose --project-directory "$ROOT" "$@"; }

# Print, one per line, the command an MCP client must run to start a server inside the
# container: the first line is the executable, the rest are its arguments.
mcp_command() {
  local script=$1
  command -v docker
  if [ -n "${DOCKER_HOST:-}" ]; then
    printf '%s\n' --host "$DOCKER_HOST"
  fi
  printf '%s\n' compose --project-directory "$ROOT" -f "$ROOT/compose.yaml" exec -T kali /opt/mcp/bin/python -I "/opt/$script"
}
