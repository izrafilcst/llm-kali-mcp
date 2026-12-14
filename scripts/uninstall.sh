#!/usr/bin/env bash
# Stop the lab and remove what setup.sh created.
set -euo pipefail
# shellcheck source=scripts/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

usage() {
  cat <<'EOF'
Usage: scripts/uninstall.sh [--purge-image] [--purge-rootless] [--yes]

  (default)         docker compose down -v: removes the containers, network and volumes
                    (config/scope.conf is yours and is kept)
  --purge-image     also removes the built Kali and gateway images
  --purge-rootless  also stops/disables the dedicated rootless daemon and deletes its files
                    ($LLM_KALI_MCP_HOME, default ~/.local/share/llm-kali-mcp/docker) including every image
  --yes             do not ask for confirmation
EOF
}

IMAGE=0 ROOTLESS=0 YES=0
for arg in "$@"; do
  case $arg in
    --purge-image) IMAGE=1 ;;
    --purge-rootless) ROOTLESS=1 ;;
    --yes|-y) YES=1 ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "unknown option: $arg" ;;
  esac
done

if [ "$YES" != 1 ]; then
  read -r -p "This deletes the lab containers and volumes. Continue? [y/N] " answer
  [ "$answer" = y ] || [ "$answer" = Y ] || exit 1
fi

load_docker_host
load_settings
if docker info >/dev/null 2>&1; then
  log "removing containers, network and volumes"
  dc down -v --remove-orphans
  if [ "$IMAGE" = 1 ]; then
    log "removing the images llm-kali-mcp:$KALI_PROFILE and llm-kali-mcp-gateway:local"
    docker rmi "llm-kali-mcp:$KALI_PROFILE" llm-kali-mcp-gateway:local || true
  fi
else
  warn "Docker daemon not reachable; skipping container cleanup"
fi

if [ "$ROOTLESS" = 1 ]; then
  STATE=${LLM_KALI_MCP_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/llm-kali-mcp/docker}
  log "stopping the rootless daemon and deleting $STATE"
  systemctl --user disable --now llm-kali-docker.service 2>/dev/null || true
  rm -f "$HOME/.config/systemd/user/llm-kali-docker.service"
  systemctl --user daemon-reload
  # The data root holds files owned by subordinate uids; only rootlesskit (which enters the
  # user namespace) can remove them. Under no_new_privs (some sandboxes, CI wrappers) the
  # setuid newuidmap fails, so retry through a transient systemd user unit.
  if [ -x "$STATE/bin/rootlesskit" ] && [ -d "$STATE/data" ]; then
    "$STATE/bin/rootlesskit" rm -rf "$STATE/data" 2>/dev/null \
      || systemd-run --user --pipe --quiet --wait "$STATE/bin/rootlesskit" rm -rf "$STATE/data" \
      || warn "could not remove $STATE/data; run: $STATE/bin/rootlesskit rm -rf $STATE/data"
  fi
  rm -rf "$STATE" || warn "could not fully remove $STATE"
  rm -f "$ROOT/.docker-host"
fi

rm -f "$SETTINGS_FILE" "$ROOT/build.log"
log "done"
