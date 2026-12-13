#!/usr/bin/env bash
# Check the lab end to end: daemon, containers, hardening, network, and both MCP servers.
# Exit status is non-zero if any check fails.
# shellcheck disable=SC2016  # single quotes are deliberate: expansion must happen inside the container
set -uo pipefail
# shellcheck source=scripts/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
load_docker_host
load_settings

PASS=0 FAIL=0
ok()   { printf '  PASS  %s\n' "$*"; PASS=$((PASS + 1)); }
bad()  { printf '  FAIL  %s\n' "$*"; FAIL=$((FAIL + 1)); }
check() { # check "description" command...
  local what=$1; shift
  if "$@" >/dev/null 2>&1; then ok "$what"; else bad "$what"; fi
}
probe() { # probe server-script [probe args...]; prints the JSON result
  local script=$1; shift
  mapfile -t argv < <(mcp_command "$script")
  python3 "$ROOT/scripts/mcp_probe.py" "$@" -- "${argv[@]}"
}
field() { python3 -c 'import json,sys; v=json.load(sys.stdin).get(sys.argv[1], ""); print(v if not isinstance(v, list) else " ".join(v))' "$1"; }

echo "Docker"
check "daemon reachable${DOCKER_HOST:+ ($DOCKER_HOST)}" docker info
for svc in kali juice; do
  state=$(dc ps --format '{{.State}}' "$svc" 2>/dev/null)
  if [ "$state" = running ]; then ok "service $svc is running"; else bad "service $svc is '$state' (expected running)"; fi
done

echo "Kali container"
cid=$(dc ps -q kali 2>/dev/null)
if [ -n "$cid" ]; then
  facts=$(docker inspect "$cid" --format '{{.Config.User}} {{.HostConfig.ReadonlyRootfs}} {{.HostConfig.CapDrop}} {{.HostConfig.SecurityOpt}}')
  case $facts in
    "65534:65534 true [ALL] [no-new-privileges:true]") ok "hardening: user 65534, read-only root, cap_drop ALL, no-new-privileges" ;;
    *) bad "hardening differs from the expected profile: $facts" ;;
  esac
else
  bad "kali container not found"
fi
# Run each tool, not just locate it: a binary with file capabilities exists but fails to exec
# (EPERM) under cap_drop ALL.
for cmd in "nmap --version" "nikto -Version" "sqlmap --version" "ffuf -V" "whatweb --version" "curl --version"; do
  check "tool runs: $cmd" dc exec -T kali sh -c "$cmd"
done
check "tool runs: nc (netcat) reaches the target port" dc exec -T kali sh -c 'nc -z -w 5 juice 3000'
check "unprivileged user can write to /tmp" dc exec -T kali sh -c 'echo ok > /tmp/.doctor && rm /tmp/.doctor'
check "kali reaches the target (http://juice:3000 answers 200)" \
  dc exec -T kali sh -c 'test "$(curl -s -o /dev/null -w "%{http_code}" --max-time 10 http://juice:3000/)" = 200'
if [ "$EGRESS" = 1 ]; then
  check "internet egress works (https://example.com answers 200)" \
    dc exec -T kali sh -c 'test "$(curl -s -o /dev/null -w "%{http_code}" --max-time 10 https://example.com/)" = 200'
else
  check "isolated: internet is unreachable (https://example.com fails)" \
    dc exec -T kali sh -c '! curl -s -o /dev/null --max-time 6 https://example.com/'
fi

echo "MCP kali-lab"
out=$(probe kali_lab.py --call target_status '{}')
if [ "$(printf '%s' "$out" | field ok)" = True ]; then
  tools=$(printf '%s' "$out" | field tools)
  ok "handshake and tools/list ($(printf '%s' "$tools" | wc -w) tools)"
  case $(printf '%s' "$out" | field call_text) in
    *"200 OK"*) ok "target_status returned 200 OK" ;;
    *) bad "target_status did not return 200 OK" ;;
  esac
  if [ "$KALI_MCP_ENABLE_SHELL" = 1 ]; then
    case " $tools " in *" run_shell "*) ok "run_shell is registered (enabled)" ;; *) bad "run_shell should be registered" ;; esac
  else
    case " $tools " in *" run_shell "*) bad "run_shell is registered but should be off" ;; *) ok "run_shell is not registered (default)" ;; esac
  fi
else
  bad "kali-lab: $(printf '%s' "$out" | field error)"
fi

echo "MCP kali-status"
out=$(probe kali_status.py --read kali://local/os-release)
if [ "$(printf '%s' "$out" | field ok)" = True ]; then
  case $(printf '%s' "$out" | field read_text) in
    *ID=kali*) ok "resource kali://local/os-release reports Kali" ;;
    *) bad "os-release does not say ID=kali" ;;
  esac
else
  bad "kali-status: $(printf '%s' "$out" | field error)"
fi

echo
echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
