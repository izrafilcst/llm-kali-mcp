#!/usr/bin/env bash
# Check the lab end to end: daemon, containers, hardening, network scope, and both MCP servers.
# Exit status is non-zero if any check fails. Network checks only contact IANA's reserved
# example.com / example.net / example.org and public DNS/IP controls, never your scope targets.
# shellcheck disable=SC2016  # single quotes are deliberate: expansion must happen inside the container
set -uo pipefail
# shellcheck source=scripts/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
load_docker_host
load_settings

PASS=0 FAIL=0 SKIP=0
ok()   { printf '  PASS  %s\n' "$*"; PASS=$((PASS + 1)); }
bad()  { printf '  FAIL  %s\n' "$*"; FAIL=$((FAIL + 1)); }
skip() { printf '  SKIP  %s\n' "$*"; SKIP=$((SKIP + 1)); }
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

echo "Docker (mode: $SCOPE_MODE)"
check "daemon reachable${DOCKER_HOST:+ ($DOCKER_HOST)}" docker info
for svc in gateway kali; do
  state=$(dc ps --format '{{.State}}' "$svc" 2>/dev/null)
  if [ "$state" = running ]; then ok "service $svc is running"; else bad "service $svc is '$state' (expected running)"; fi
done
gid=$(dc ps -q gateway 2>/dev/null)
if [ -n "$gid" ] && [ "$(docker inspect "$gid" --format '{{.State.Health.Status}}')" = healthy ]; then
  ok "gateway is healthy (firewall loaded, DNS filter listening)"
else
  bad "gateway is not healthy (scripts/scope.sh logs)"
fi

echo "Kali container"
cid=$(dc ps -q kali 2>/dev/null)
if [ -n "$cid" ]; then
  facts=$(docker inspect "$cid" --format '{{.Config.User}} {{.HostConfig.ReadonlyRootfs}} {{.HostConfig.CapDrop}} {{.HostConfig.SecurityOpt}}')
  case $facts in
    "65534:65534 true [ALL] [no-new-privileges:true]") ok "hardening: user 65534, read-only root, cap_drop ALL, no-new-privileges" ;;
    *) bad "hardening differs from the expected profile: $facts" ;;
  esac
  case $(docker inspect "$cid" --format '{{.HostConfig.NetworkMode}}') in
    container:*) ;;
    *) bad "kali is not configured to join the gateway's network namespace" ;;
  esac
  if kali_attached; then
    ok "network: kali is in the gateway's current namespace"
  else
    bad "kali is in a stale namespace (gateway restarted): run scripts/setup.sh --skip-build"
  fi
else
  bad "kali container not found"
fi
check "no capabilities held (CapEff is zero, so the firewall cannot be changed from Kali)" \
  dc exec -T kali sh -c 'grep -q "^CapEff:[[:space:]]*0*$" /proc/self/status'
# Run each tool, not just locate it: a binary with file capabilities exists but fails to exec
# (EPERM) under cap_drop ALL.
for cmd in "nmap --version" "nikto -Version" "sqlmap --version" "ffuf -V" "whatweb --version" "curl --version"; do
  check "tool runs: $cmd" dc exec -T kali sh -c "$cmd"
done
check "unprivileged user can write to /tmp" dc exec -T kali sh -c 'echo ok > /tmp/.doctor && rm /tmp/.doctor'

echo "Network ($SCOPE_MODE)"
if [ "$SCOPE_MODE" = open ]; then
  check "internet reachable (https://example.com answers 200)" \
    dc exec -T kali sh -c 'test "$(curl -s -o /dev/null -w "%{http_code}" --max-time 10 https://example.com/)" = 200'
else
  if "$ROOT/scripts/scope.sh" validate >/dev/null 2>&1; then ok "scope file parses"; else bad "scope file does not parse (scripts/scope.sh validate)"; fi
  check "gateway firewall table is loaded" dc exec -T gateway nft list table inet llmscope
  check "gateway drops by default (output chain policy drop)" \
    dc exec -T gateway sh -c 'nft list chain inet llmscope output | grep -q "policy drop"'
  # Positive control: every check below is negative, so they would also pass with a dead
  # network. Prove the first plain host you allow resolves and answers.
  allowed=$(sed -n 's/^[[:space:]]*allow[[:space:]]\+\([A-Za-z0-9][A-Za-z0-9.-]*\)\([[:space:]].*\)\{0,1\}$/\1/p' "$CONFIG_DIR/scope.conf" 2>/dev/null | grep -E '[A-Za-z]' | head -n 1)
  if [ -n "$allowed" ]; then
    check "in-scope name resolves ($allowed)" dc exec -T kali getent hosts "$allowed"
    check "in-scope site answers (https://$allowed): the network is alive" \
      dc exec -T kali sh -c "test \"\$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 https://$allowed/)\" != 000"
  else
    skip "positive control: no plain 'allow <name>' rule in the scope file"
  fi
  control=""
  for candidate in example.com example.net example.org; do
    if ! "$ROOT/scripts/scope.sh" check "$candidate" >/dev/null 2>&1; then control=$candidate; break; fi
  done
  if [ -z "$control" ]; then
    skip "negative controls: example.com, .net and .org are all in your scope"
  else
    check "out-of-scope name does not resolve ($control)" dc exec -T kali sh -c "! getent hosts $control"
    check "out-of-scope site is unreachable (https://$control)" \
      dc exec -T kali sh -c "! curl -s -o /dev/null --max-time 6 https://$control/"
  fi
  if "$ROOT/scripts/scope.sh" check 1.1.1.1 >/dev/null 2>&1; then
    skip "direct-IP control: 1.1.1.1 is in your scope"
  else
    check "out-of-scope IP is unreachable (1.1.1.1:443)" \
      dc exec -T kali sh -c '! curl -sk -o /dev/null --max-time 6 https://1.1.1.1/'
  fi
  check "DNS cannot bypass the filter (8.8.8.8:53 is unreachable)" dc exec -T kali python3 -c '
import socket, struct, sys
q = struct.pack("!HHHHHH", 1, 0x0100, 1, 0, 0, 0) + b"\x07example\x03com\x00" + struct.pack("!HH", 1, 1)
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.settimeout(3)
try:
    s.sendto(q, ("8.8.8.8", 53)); s.recvfrom(512)
except OSError:
    sys.exit(0)
sys.exit(1)'
fi

echo "MCP kali-lab"
if [ "$SCOPE_MODE" = open ]; then
  call_args='{"url":"https://example.com/"}'; expect="HTTP/* 200"
else
  call_args='{"url":"https://'"${control:-example.com}"'/"}'; expect="refused (out of scope)"
fi
out=$(probe kali_lab.py --call target_status "$call_args")
if [ "$(printf '%s' "$out" | field ok)" = True ]; then
  tools=$(printf '%s' "$out" | field tools)
  ok "handshake and tools/list ($(printf '%s' "$tools" | wc -w) tools)"
  # shellcheck disable=SC2254  # $expect is a glob on purpose ("HTTP/* 200" covers HTTP/1.1 and HTTP/2)
  case $(printf '%s' "$out" | field call_text) in
    *$expect*) ok "target_status: '$expect' as expected for mode $SCOPE_MODE" ;;
    *) bad "target_status did not return '$expect'" ;;
  esac
  if [ "$KALI_MCP_ENABLE_SHELL" = 1 ]; then
    case " $tools " in *" run_shell "*) ok "run_shell is registered (enabled)" ;; *) bad "run_shell should be registered" ;; esac
  else
    case " $tools " in *" run_shell "*) bad "run_shell is registered but should be off" ;; *) ok "run_shell is not registered (default)" ;; esac
  fi
  info=$(probe kali_lab.py --call scope_info '{}')
  case $(printf '%s' "$info" | field call_text) in
    "mode: $SCOPE_MODE"*) ok "scope_info reports mode $SCOPE_MODE" ;;
    *) bad "scope_info does not report mode $SCOPE_MODE" ;;
  esac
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
echo "$PASS passed, $FAIL failed, $SKIP skipped"
[ "$FAIL" -eq 0 ]
