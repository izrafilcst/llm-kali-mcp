# MCP tool reference

Two MCP servers run **inside** the Kali container. The client starts each one with
`docker compose exec -T kali /opt/mcp/bin/python -I /opt/<script>` (see
[`scripts/mcp-config.sh`](../scripts/mcp-config.sh)), so they talk stdio through that process.

| Server | Script | What it offers |
| --- | --- | --- |
| `kali-lab` | `/opt/kali_lab.py` | 10 tools that take a target, `scope_info`, `read_path`, and `run_shell` when enabled |
| `kali-status` | `/opt/kali_status.py` | 1 resource: `kali://local/os-release` |

In **scoped** mode (`setup --isolated`) every tool that takes a target checks it against
[`config/scope.conf`](scope.md) first and answers `refused (out of scope): ...` instead of running. In **open**
mode nothing is checked. `scope_info` tells the agent which mode it is in and lists the rules.

All outputs start with `exit=<code>`; `exit=timeout` means the process group was killed. ANSI colors are
stripped and output is truncated to 12,000 characters (60,000 for `run_shell`).

## Tools that take a target

| Tool | Arguments | What it runs | Time cap |
| --- | --- | --- | --- |
| `target_status` | `url` | `curl -D -`: status line and headers | 15 s |
| `http_request` | `url`, `method`, `headers[]`, `data`, `cookie` | `curl -i --path-as-is` | 30 s |
| `raw_http` | `host`, `port`, `request` (≤ 4096 bytes, no NUL) | literal request over `nc` | 12 s |
| `nmap_scan` | `target` (host, IP or network), `ports` (`"80,443"`, `"1-1024"`) | `nmap -sT -Pn` | 90 s |
| `nikto_scan` | `url` | `nikto -maxtime 90s` | 130 s |
| `whatweb_scan` | `url` | `whatweb -a 3` | 60 s |
| `dir_fuzz` | `url`, `wordlist`, `extensions`, `match_codes`, `filter_size` | `ffuf -ac` on `<url>/FUZZ` | 240 s |
| `sqlmap_scan` | `url` (with query string), `data`, `parameter`, `level` 1-5, `risk` 1-3 | `sqlmap --batch` | 300 s |

URLs must be full `http://` or `https://` URLs with no whitespace and must not start with `-`; hosts must not
start with `-` (so a value cannot be read as a tool option).

## Other tools

| Tool | Arguments | Notes |
| --- | --- | --- |
| `scope_info` | none | `mode: open` or `mode: scoped` plus the rules of the scope file |
| `decode_jwt` | `token` | decodes header and payload, **does not verify** the signature |
| `toolkit_versions` | none | version line of curl, nmap, nikto, sqlmap, ffuf, whatweb |
| `read_path` | `path`, `offset`, `limit` | Always on. Lists a directory or reads a file anywhere in the container (for example `/usr/share/wordlists`, `/usr/share/nmap/scripts`). Files are paged: the header says the next offset. |
| `run_shell` | `command`, `timeout` (max 900 s) | **Only when the stack starts with `KALI_MCP_ENABLE_SHELL=1`** (`setup --enable-shell`). Runs `bash -c`, so any installed tool works. The per-target checks above do **not** apply to what you type here; in scoped mode the gateway still blocks everything outside the scope file. |

All tools except `decode_jwt`, `scope_info` and `read_path` are `async`: a long scan does not block other calls.
On timeout or when the client cancels, the whole process group is killed.

## Example calls and outputs

Captured against `example.com` (an IANA-reserved name that exists for documentation) with the scope file
`allow example.com`, on one machine. I did not run `dir_fuzz` or `sqlmap_scan` against it, so there is no sample
for those. Times and counts: [benchmarks.md](benchmarks.md).

`scope_info`:

```text
mode: scoped (file /etc/llm-kali-mcp/scope.conf); exclusions win over allow rules; names and IPs outside the allow rules are unreachable
line 1: allow example.com
```

`target_status` with `{"url": "https://example.com/"}` (first lines):

```text
exit=0
HTTP/2 200
date: Sun, 13 Dec 2026 22:24:22 GMT
content-type: text/html; charset=utf-8
```

`nmap_scan` with `{"target": "example.com", "ports": "443"}`:

```text
exit=0
Starting Nmap 7.991 ( https://nmap.org ) at 2026-12-13 22:24 +0000
Nmap scan report for example.com (172.66.147.243)
Host is up (0.026s latency).
Other addresses for example.com (not scanned): 104.20.23.154 2606:4700:10::ac42:93f3 2606:4700:10::6814:179a

PORT    STATE SERVICE
443/tcp open  https
```

Out of scope, in scoped mode:

```text
refused (out of scope): example.org port 443 is not in scope
refused (out of scope): network 10.0.0.0/8 is not fully inside an allowed network
```

`raw_http` with `{"host": "example.com", "port": 80, "request": "HEAD / HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n"}` (first lines):

```text
exit=0
HTTP/1.1 200 OK
Date: Sun, 13 Dec 2026 22:24:25 GMT
```

`decode_jwt` with `{"token": "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0ZSJ9.x"}`:

```text
header: {"alg": "RS256"}
payload: {"sub": "teste"}
```

`read_path` with `{"path": "/usr/share/nmap/scripts"}` (first lines):

```text
/usr/share/nmap/scripts (612 entries)
acarsd-info.nse
address-info.nse
afp-brute.nse
```

`read_path` with `{"path": "/usr/share/wordlists/dirb/common.txt", "offset": 0, "limit": 60}`:

```text
/usr/share/wordlists/dirb/common.txt (35849 bytes, offset 0-60, next offset: 60)

.bash_history
.bashrc
...
```

`run_shell` (enabled) with `{"command": "id -u; pwd", "timeout": 30}`:

```text
exit=0
65534
/tmp
```

`run_shell` with `{"command": "sleep 300", "timeout": 2}` (kills the group, leaves no zombies):

```text
exit=timeout

stderr: timed out after 2s
```

## Limits to know

- The container user is `65534` with every capability dropped and a read-only root. Only `/tmp` (256 MB tmpfs,
  wiped on every container recreate) is writable. Scans that need raw sockets (`nmap -sS`, `-O`) do not work;
  the MCP uses `-sT`.
- `nikto` and `sqlmap` results are tool output, not findings.
- The `sqlmap` tool writes under `/tmp/sqlmap`.
- The 900 s ceiling of `run_shell` is a server-side cap. A single call of 200 s was verified through an MCP
  client; longer calls depend on your client's own tool-call timeout.
- `nmap` prints the other addresses of a name it does not scan; in scoped mode those are still reachable if
  the name is in scope (see [scope.md](scope.md)).
