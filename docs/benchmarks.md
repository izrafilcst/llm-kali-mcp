# Measured numbers

Everything here was measured on one machine; treat it as an order of magnitude, not a promise.

**Machine:** Debian 13 (kernel 6.12), 15 GB RAM, NVMe disk, a download link of about 44 MB/s,
rootless Docker 29.10.2 (BuildKit built in), Kali base image pinned in the `Dockerfile`
(Kali 2026.4 at the time).

## Image builds

| Profile | `apt` "Need to get" | Fetched (as printed by apt) | Packages set up | Packages in the image | Image size |
| --- | --- | --- | --- | --- | --- |
| `headless` | 2,091 MB | 2,090 MB in 48 s (43.3 MB/s) | 1,807 (5 upgraded, 1,802 new) | 1,882 | 13.6 GB |
| `everything` | 14.0 GB | 14.0 GB in 5 min 21 s (43.6 MB/s) | 4,425 (6 upgraded, 4,419 new) | 4,499 | 63.3 GB |

Build time is the sum of the BuildKit step times from the log:

| Profile | apt step | Export | Other steps | Total |
| --- | --- | --- | --- | --- |
| `headless` | 393 s | 296 s (inferred: the step after the last build stage) | 11 s | about 12 min |
| `everything` | 1,495 s | 1,248 s | 10 s | about 46 min |

Disk: while building `everything` the data root grew from 29 GB to 125 GB used (96 GB, image plus
build cache). `setup.sh` warns below 30 GB free for `headless` and 100 GB for `everything`; the
thresholds for `core`, `default` and `large` are guesses.

`apt` prints `Get:` when a download *starts*, so the live bar in `build_progress.py` is an
approximation: bytes are counted when a package starts downloading, and speed and ETA use the
average since the first download (a windowed speed jumped between about 2 and 130 MB/s on the
`everything` log because of large packages such as a 307 MB editor). With the average, replaying
that log shows 41 to 70 MB/s along the way and 43.7 MB/s at 90%, against 43.6 MB/s printed by apt
at the end; the ETA at 60% reads 02:15. The summary line uses apt's own numbers. The bar was
replayed against the real `everything` log (26,012 redraws in a TTY, ending at
`download: 14.0 GB in 05:21 (apt reports 43.6 MB/s)`).

## MCP tools

Measured through an MCP client against the bundled Juice Shop. The rows about `nmap_scan`,
`nikto_scan`, `run_shell` and concurrency were taken on the author's running lab (the
`everything` image, the same server code under the name `kali-offense`); `dir_fuzz` and the
13-call check at the end of this page were run against the repository's own `headless` stack.

| Call | Result |
| --- | --- |
| `nmap_scan {"ports": "3000"}` | `3000/tcp open`, scanned in 0.52 s |
| `nikto_scan` | 8,646 requests, 27 items reported, 2 errors; finished in about 80 s (cap 130 s) |
| `dir_fuzz` (default wordlist, `headless` stack) | 16 distinct paths (`api apis assets ftp media profile promotion redirect rest restaurants restore restricted restored robots.txt video Video`), in 13 s |
| `run_shell {"command": "sleep 200; echo ok", "timeout": 300}` | `exit=0 ok` after 3 min 20.4 s |
| `read_path` issued while that `sleep 200` was running | answered in 0.013 s (the tools are `async`) |
| `read_path`, `run_shell`, `target_status` issued 3 s into a running `nikto_scan` | all answered immediately |
| `run_shell {"command": "sleep 300 & sleep 300", "timeout": 2}` | `exit=timeout` after about 3 s; no zombie or `sleep` left in the container |
| container after the daemon is restarted gracefully | `Up` again within 12 s with no command (`restart: unless-stopped`) |

## All tools through `mcp_probe.py`

On the repository's `headless` stack (with `--enable-shell`), one call per tool through
`scripts/mcp_probe.py`, each returning `ok` with `isError` false: `target_status`, `http_request`,
`raw_http`, `nmap_scan`, `whatweb_scan`, `decode_jwt`, `toolkit_versions`, `read_path`,
`run_shell` (a normal call, and a 2 s timeout that returned `exit=timeout`), `dir_fuzz`,
`nikto_scan`, `sqlmap_scan`. The tool list had 12 entries. The `sqlmap_scan` and `nikto_scan`
outputs were only checked for `exit=0`, not read for findings.

## What was not measured

Memory use of the containers, the time of `core`, `default` and `large` builds, and `sqlmap_scan`
runtime after the tools were made asynchronous.
