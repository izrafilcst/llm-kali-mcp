#!/usr/bin/env bash
# Work with the scope file: show it, edit it, test a target against it, apply it to the gateway.
set -euo pipefail
# shellcheck source=scripts/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
load_docker_host
load_settings

SCOPE_CONF="$CONFIG_DIR/scope.conf"

usage() {
  cat <<'EOF'
Usage: scripts/scope.sh <command>

  show                  mode and the active scope file
  validate              parse the scope file and report errors
  edit                  open the scope file in $EDITOR (default: nano, then vi)
  check TARGET [PORTS]  would TARGET be allowed? TARGET: URL, host, host:port, IP or network;
                        PORTS: 80,443,8000-8100 (checks every port)
  reload                validate the file, then tell the running gateway to apply it
  logs [N]              the gateway's decisions: allowed addresses and denied DNS names

Edit config/scope.conf, then run `reload`. The scope is enforced only in scoped mode
(scripts/setup.sh --isolated).
EOF
}

# Run mcp/scope.py on the host against the scope file.
py_scope() {
  command -v python3 >/dev/null || die "python3 is required"
  python3 - "$SCOPE_CONF" "$ROOT/mcp" "$@" <<'PY'
import sys
conf, libdir, command, *rest = sys.argv[1:]
sys.path.insert(0, libdir)
from scope import Scope, ScopeError, parse_port_list
try:
    scope = Scope.load(conf)
except OSError as exc:
    sys.exit(f"cannot read {conf}: {exc}")
except ScopeError as exc:
    sys.exit(f"{conf}: {exc}")
if command == "validate":
    n_allow, n_deny = len(scope.of("allow")), len(scope.of("deny"))
    print(f"{conf}: {n_allow} allow rule(s), {n_deny} deny rule(s)")
    if scope.empty:
        print("warning: no allow rule, so nothing will be reachable")
elif command == "check":
    target = rest[0]
    ports = parse_port_list(rest[1]) if len(rest) > 1 else None
    allowed, reason = scope.check_target(target, ports)
    print(("ALLOWED  " if allowed else "REFUSED  ") + reason)
    sys.exit(0 if allowed else 1)
PY
}

cmd=${1:-}
[ $# -gt 0 ] && shift
case $cmd in
  validate) py_scope validate ;;
  show)
    echo "mode: $SCOPE_MODE   file: $SCOPE_CONF"
    if [ "$SCOPE_MODE" != scoped ]; then
      echo "(open mode: the file is not enforced; use scripts/setup.sh --isolated to enforce it)"
    fi
    [ -f "$SCOPE_CONF" ] && grep -vE '^\s*(#|$)' "$SCOPE_CONF" || echo "(no scope file yet)"
    ;;
  edit)
    [ -f "$SCOPE_CONF" ] || { mkdir -p "$CONFIG_DIR"; cp "$ROOT/config/scope.example.conf" "$SCOPE_CONF"; }
    "${EDITOR:-$(command -v nano || command -v vi)}" "$SCOPE_CONF"
    py_scope validate
    echo "Apply it with: scripts/scope.sh reload"
    ;;
  check)
    [ $# -ge 1 ] || die "check needs a TARGET"
    py_scope check "$@"
    ;;
  reload)
    py_scope validate
    if [ "$SCOPE_MODE" != scoped ]; then
      warn "mode is '$SCOPE_MODE': nothing is enforced. Run scripts/setup.sh --skip-build --isolated to switch."
      exit 0
    fi
    dc kill -s HUP gateway
    sleep 2
    dc logs --no-log-prefix --tail 6 gateway
    ;;
  logs)
    dc logs --no-log-prefix --tail "${1:-40}" gateway
    ;;
  -h|--help|help|"") usage ;;
  *) usage >&2; die "unknown command: $cmd" ;;
esac
