# MCP tool reference

Two MCP servers run **inside** the Kali container. The client starts each one with
`docker compose exec -T kali /opt/mcp/bin/python -I /opt/<script>` (see
[`scripts/mcp-config.sh`](../scripts/mcp-config.sh)), so they talk stdio through that process.

| Server | Script | What it offers |
| --- | --- | --- |
| `kali-lab` | `/opt/kali_lab.py` | 10 tools, fixed to one target, plus `run_shell` when enabled |
| `kali-status` | `/opt/kali_status.py` | 1 resource: `kali://local/os-release` |

The "fixed" tools only ever address `http://$TARGET_HOST:$TARGET_PORT` (`juice:3000` by default,
set in `compose.yaml`). They take a path, a port list or a wordlist, never a host.

All outputs start with `exit=<code>`; `exit=timeout` means the process group was killed. ANSI
colors are stripped and output is truncated to 12,000 characters (60,000 for `run_shell`).

## Fixed tools

| Tool | Arguments | What it runs | Time cap |
| --- | --- | --- | --- |
| `target_status` | none | `curl -D -` on `/` (status line and headers) | 15 s |
| `http_request` | `path`, `method`, `headers[]`, `data`, `cookie` | `curl -i --path-as-is` | 30 s |
| `raw_http` | `request` (≤ 4096 bytes, no NUL) | literal request over `nc` | 12 s |
| `nmap_scan` | `ports` (`"3000"`, `"80,443"`, `"1-1024"`) | `nmap -sT -Pn` | 90 s |
| `nikto_scan` | none | `nikto -maxtime 90s` | 130 s |
| `whatweb_scan` | none | `whatweb -a 3` | 60 s |
| `dir_fuzz` | `wordlist`, `extensions`, `match_codes`, `filter_size` | `ffuf -ac` on `/FUZZ` | 240 s |
| `sqlmap_scan` | `path`, `data`, `parameter`, `level` 1-5, `risk` 1-3 | `sqlmap --batch` | 300 s |
| `decode_jwt` | `token` | decodes header and payload, **does not verify** the signature | instant |
| `toolkit_versions` | none | version line of curl, nmap, nikto, sqlmap, ffuf, whatweb | 20 s each |

Other tools:

| Tool | Arguments | Notes |
| --- | --- | --- |
| `read_path` | `path`, `offset`, `limit` | Always on. Lists a directory or reads a file anywhere in the container (for example `/usr/share/wordlists`, `/usr/share/nmap/scripts`). Files are paged: the header says the next offset. |
| `run_shell` | `command`, `timeout` (max 900 s) | **Only when the stack starts with `KALI_MCP_ENABLE_SHELL=1`** (`setup.sh --enable-shell`). Runs `bash -c`, so any installed tool works. |

All tools except `decode_jwt` and `read_path` are `async`: a long scan does not block other
calls. On timeout or when the client cancels, the whole process group is killed.

## Example calls and outputs

These were captured against the bundled Juice Shop (`juice:3000`). Times and counts are from one
machine; see [benchmarks.md](benchmarks.md).

`target_status`:

```text
exit=0
HTTP/1.1 200 OK
Access-Control-Allow-Origin: *
X-Content-Type-Options: nosniff
X-Frame-Options: SAMEORIGIN
Permissions-Policy: payment=(self)
X-Recruiting: /#/jobs
Accept-Ranges: bytes
```

`nmap_scan` with `{"ports": "3000"}`:

```text
exit=0
Starting Nmap 7.991 ( https://nmap.org ) at 2026-12-13 18:27 +0000
Nmap scan report for juice (172.20.0.3)
Host is up (0.000013s latency).

PORT     STATE SERVICE
3000/tcp open  ppp

Nmap done: 1 IP address (1 host up) scanned in 0.52 seconds
```

`dir_fuzz` with no arguments (the `-ac` filter drops the single-page-app catch-all, so only
distinct paths are listed; the real output has 16 entries, the first ones shown here):

```text
exit=0
api
apis
assets
ftp
media
profile
promotion
...
```

`decode_jwt` with `{"token": "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0ZSJ9.x"}`:

```text
header: {"alg": "RS256"}
payload: {"sub": "teste"}
```

`raw_http` with `{"request": "GET /rest/admin/application-version HTTP/1.1\r\nHost: juice\r\nConnection: close\r\n\r\n"}`:

```text
exit=0
HTTP/1.1 200 OK
Access-Control-Allow-Origin: *
...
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

- The container user is `65534` with every capability dropped and a read-only root. Only `/tmp`
  (256 MB tmpfs, wiped on every container recreate) is writable. Scans that need raw sockets
  (`nmap -sS`, `-O`) do not work; the MCP uses `-sT`.
- `nikto` and `sqlmap` results are tool output, not findings.
- The `sqlmap` tool writes under `/tmp/sqlmap`.
- The 900 s ceiling of `run_shell` is a server-side cap. A single call of 200 s was verified
  through an MCP client; longer calls depend on your client's own tool-call timeout.
