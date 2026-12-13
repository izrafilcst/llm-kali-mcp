#!/usr/bin/env bash
# Build and start the lab (Kali + Juice Shop), then verify it and print the MCP client config.
set -euo pipefail
# shellcheck source=scripts/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

usage() {
  cat <<'EOF'
Usage: scripts/setup.sh [options]

Tool profile (what is installed in the Kali image):
  (default)            kali-linux-headless
  --everything         kali-linux-everything (huge: ~14 GB download, ~63 GB image)
  --profile NAME       core | headless | default | large | everything

Lab options:
  --isolated           Kali only reaches the Juice Shop (no internet). Default: internet allowed.
  --enable-shell       register the run_shell MCP tool (arbitrary bash in the container)
  --juice-port N       host loopback port for the Juice Shop (default 3000)

Docker:
  --rootless           first install a dedicated rootless Docker daemon (scripts/install-rootless-docker.sh)
  --docker-host URL    talk to this Docker daemon (otherwise DOCKER_HOST or the default socket)

Other:
  --skip-build         reuse the image already built
  --yes                do not ask for confirmation
  -h, --help           this help
EOF
}

load_settings
ROOTLESS=0 SKIP_BUILD=0 ASSUME_YES=0
while [ $# -gt 0 ]; do
  case $1 in
    --everything)    KALI_PROFILE=everything ;;
    --profile)       [ $# -ge 2 ] || die "--profile needs a value"; KALI_PROFILE=$2; shift ;;
    --isolated)      EGRESS=0 ;;
    --enable-shell)  KALI_MCP_ENABLE_SHELL=1 ;;
    --juice-port)    [ $# -ge 2 ] || die "--juice-port needs a value"; JUICE_PORT=$2; shift ;;
    --rootless)      ROOTLESS=1 ;;
    --docker-host)   [ $# -ge 2 ] || die "--docker-host needs a value"; DOCKER_HOST=$2; export DOCKER_HOST; shift ;;
    --skip-build)    SKIP_BUILD=1 ;;
    --yes|-y)        ASSUME_YES=1 ;;
    -h|--help)       usage; exit 0 ;;
    *)               usage >&2; die "unknown option: $1" ;;
  esac
  shift
done

case $KALI_PROFILE in core|headless|default|large|everything) ;; *) die "invalid profile: $KALI_PROFILE" ;; esac
case $JUICE_PORT in ''|*[!0-9]*) die "invalid --juice-port: $JUICE_PORT" ;; esac

if [ "$ROOTLESS" = 1 ]; then
  "$ROOT/scripts/install-rootless-docker.sh"
fi
load_docker_host
save_settings
load_settings   # recompute COMPOSE_FILE from the saved values

# --- preflight --------------------------------------------------------------------------------
command -v docker >/dev/null || die "docker not found (install Docker, or use --rootless)"
docker compose version >/dev/null 2>&1 || die "the 'docker compose' plugin (v2) is required"
command -v python3 >/dev/null || die "python3 is required (progress bar and MCP probe)"
command -v curl >/dev/null || die "curl is required"
docker info >/dev/null 2>&1 || die "cannot reach the Docker daemon${DOCKER_HOST:+ at $DOCKER_HOST} (try --rootless, or start Docker)"

# Free space wanted on the Docker data root, in GB. Measured: the headless image is 13.6 GB;
# building "everything" consumed 96 GB (image plus build cache). The other values are estimates.
case $KALI_PROFILE in
  core) NEED_GB=10 ;; headless) NEED_GB=30 ;; default) NEED_GB=40 ;; large) NEED_GB=60 ;; everything) NEED_GB=100 ;;
esac
DATA_ROOT=$(docker info -f '{{.DockerRootDir}}' 2>/dev/null || true)
if [ -n "$DATA_ROOT" ] && [ -d "$DATA_ROOT" ]; then
  FREE_GB=$(df -P -BG "$DATA_ROOT" | awk 'NR==2 {gsub("G","",$4); print $4}')
  if [ "$FREE_GB" -lt "$NEED_GB" ]; then
    warn "profile '$KALI_PROFILE' wants about ${NEED_GB} GB free on $DATA_ROOT; only ${FREE_GB} GB available"
    if [ "$ASSUME_YES" != 1 ]; then
      read -r -p "Continue anyway? [y/N] " answer
      [ "$answer" = y ] || [ "$answer" = Y ] || exit 1
    fi
  fi
fi

log "profile=$KALI_PROFILE egress=$EGRESS shell=$KALI_MCP_ENABLE_SHELL juice-port=$JUICE_PORT${DOCKER_HOST:+ docker=$DOCKER_HOST}"
if [ "$EGRESS" = 1 ]; then
  warn "internet access is ON for the Kali container; use --isolated to keep it on the lab network only"
fi
if [ "$KALI_MCP_ENABLE_SHELL" = 1 ]; then
  warn "run_shell is ON: the MCP client can run arbitrary commands in the container"
fi

# --- build --------------------------------------------------------------------------------------
if [ "$SKIP_BUILD" != 1 ]; then
  log "building the Kali image (full log: $ROOT/build.log)"
  set +e
  dc build --progress=plain kali 2>&1 | python3 "$ROOT/scripts/build_progress.py" --log "$ROOT/build.log"
  status=${PIPESTATUS[0]}
  set -e
  if [ "$status" -ne 0 ]; then
    tail -n 30 "$ROOT/build.log" >&2 || true
    die "build failed (exit $status); see $ROOT/build.log"
  fi
fi

# --- start --------------------------------------------------------------------------------------
log "starting containers"
dc up -d --no-build
log "waiting for the Juice Shop on 127.0.0.1:$JUICE_PORT"
for _ in $(seq 1 90); do
  if curl --noproxy '*' -fsS -o /dev/null --max-time 2 "http://127.0.0.1:$JUICE_PORT/" 2>/dev/null; then
    ready=1
    break
  fi
  sleep 1
done
[ "${ready:-0}" = 1 ] || die "the Juice Shop did not answer in 90 s (docker compose logs juice)"

"$ROOT/scripts/doctor.sh"

echo
log "MCP client configuration (also: scripts/mcp-config.sh)"
"$ROOT/scripts/mcp-config.sh"
