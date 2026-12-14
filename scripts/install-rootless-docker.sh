#!/usr/bin/env bash
# Install a dedicated rootless Docker daemon for this lab, as a systemd --user service.
# Everything lives under $LLM_KALI_MCP_HOME (default ~/.local/share/llm-kali-mcp/docker); the system
# Docker, if any, is not touched. Needs a Docker CLI with the compose plugin on the host.
set -euo pipefail
# shellcheck source=scripts/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

DOCKER_VERSION=29.10.2
# SHA-256 of the static tarballs from download.docker.com (x86_64), checked before extraction.
SHA_DOCKER=6813af07af22b513006ef8c5a06ce9de8e19342274fdd300999ebd11ef5501d9
SHA_EXTRAS=6d5c1ca19b94d47a7fe07af0156fb1a228728880d2a45baaa013afa39bf2d200
BASE_URL=https://download.docker.com/linux/static/stable/x86_64

STATE=${LLM_KALI_MCP_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/llm-kali-mcp/docker}
UNIT_NAME=llm-kali-docker.service
UNIT_DIR=$HOME/.config/systemd/user

[ "$(uname -s)" = Linux ] || die "Linux only"
[ "$(uname -m)" = x86_64 ] || die "only x86_64 is supported (the tarball checksums are pinned for it)"
[ "$(id -u)" != 0 ] || die "run as a normal user, not root"
command -v systemctl >/dev/null || die "systemd is required"
command -v curl >/dev/null || die "curl is required"
command -v sha256sum >/dev/null || die "sha256sum is required"

missing=()
for bin in newuidmap newgidmap slirp4netns; do
  command -v "$bin" >/dev/null || missing+=("$bin")
done
command -v iptables >/dev/null || [ -x /usr/sbin/iptables ] || missing+=(iptables)
if [ ${#missing[@]} -gt 0 ]; then
  die "missing: ${missing[*]} (Debian/Ubuntu: sudo apt install uidmap slirp4netns iptables)"
fi
for f in /etc/subuid /etc/subgid; do
  grep -q "^$(id -un):" "$f" || die "no entry for $(id -un) in $f (see 'man subuid'; e.g. sudo usermod --add-subuids 100000-165535 --add-subgids 100000-165535 $(id -un))"
done
unshare --user --map-root-user true 2>/dev/null || die "unprivileged user namespaces are disabled (kernel.unprivileged_userns_clone / apparmor)"

if [ ! -x "$STATE/bin/dockerd" ]; then
  log "downloading Docker $DOCKER_VERSION static binaries to $STATE"
  umask 022
  mkdir -p "$STATE/download" "$STATE/bin" "$STATE/data"
  for pair in "docker-$DOCKER_VERSION.tgz:$SHA_DOCKER" "docker-rootless-extras-$DOCKER_VERSION.tgz:$SHA_EXTRAS"; do
    file=${pair%%:*} sum=${pair##*:}
    curl -fL --retry 2 --progress-bar -o "$STATE/download/$file" "$BASE_URL/$file"
    echo "$sum  $STATE/download/$file" | sha256sum -c - || die "checksum mismatch for $file"
    tar -xzf "$STATE/download/$file" -C "$STATE/bin" --strip-components=1
  done
  # docker-init is bind-mounted into containers as PID 1 (compose "init: true"); the container
  # user (65534) must be able to execute it.
  chmod 755 "$STATE/bin/docker-init"
fi

mkdir -p "$UNIT_DIR"
sed "s|@STATE@|$STATE|g" "$ROOT/systemd/$UNIT_NAME.in" > "$UNIT_DIR/$UNIT_NAME"
systemctl --user daemon-reload
systemctl --user enable --now "$UNIT_NAME"

SOCKET="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/llm-kali-mcp/docker.sock"
log "waiting for the daemon at $SOCKET"
for _ in $(seq 1 60); do
  if DOCKER_HOST="unix://$SOCKET" docker info >/dev/null 2>&1; then
    printf 'unix://%s\n' "$SOCKET" > "$ROOT/.docker-host"
    log "daemon is up; saved DOCKER_HOST to $ROOT/.docker-host"
    log "without 'loginctl enable-linger $(id -un)' the daemon only runs while you have a session"
    exit 0
  fi
  sleep 1
done
systemctl --user status "$UNIT_NAME" --no-pager -l | tail -n 20 >&2 || true
die "the daemon did not come up in 60 s (journalctl --user -u $UNIT_NAME)"
