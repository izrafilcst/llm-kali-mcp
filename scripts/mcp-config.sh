#!/usr/bin/env bash
# Print an MCP client configuration ("mcpServers" format) for the two servers in the container.
set -euo pipefail
# shellcheck source=scripts/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
load_docker_host
command -v python3 >/dev/null || die "python3 is required"

entry() {
  local name=$1 script=$2
  mapfile -t argv < <(mcp_command "$script")
  python3 - "$name" "${argv[@]}" <<'PY'
import json, sys
name, command, *args = sys.argv[1:]
print(json.dumps({name: {"type": "stdio", "command": command, "args": args}}))
PY
}

python3 - "$(entry kali-lab kali_lab.py)" "$(entry kali-status kali_status.py)" <<'PY'
import json, sys
servers = {}
for blob in sys.argv[1:]:
    servers.update(json.loads(blob))
print(json.dumps({"mcpServers": servers}, indent=2))
PY
