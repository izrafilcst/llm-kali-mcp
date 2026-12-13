# llm-kali-mcp

A Kali Linux container wired to an LLM agent through the [Model Context Protocol](https://modelcontextprotocol.io),
next to an [OWASP Juice Shop](https://owasp-juice.shop) target, with one script to build it, verify it
and print the client configuration.

> **Authorized use only.** This project gives an LLM agent offensive security tools. Use it against
> the bundled Juice Shop or against systems you own or have written permission to test. Nothing in
> this repository enforces a scope: read [docs/security.md](docs/security.md) before you point it
> at anything else.

```mermaid
flowchart LR
    client["MCP client<br/>(LLM agent)"] -- "stdio via<br/>docker compose exec" --> kali
    subgraph docker["Docker (your daemon or a dedicated rootless one)"]
        kali["kali container<br/>kali_lab.py · kali_status.py<br/>user 65534 · read-only root · no capabilities"]
        juice["juice container<br/>OWASP Juice Shop"]
        kali -- "internal network 'lab'" --> juice
    end
    kali -. "optional: network 'edge' (internet)" .-> net(("internet"))
    juice -- "127.0.0.1:3000" --> host["your browser"]
```

## Quick start

Requirements: Linux x86_64, Docker with the `compose` plugin (v2), `python3`, `curl`.
No Docker yet, or you want the lab on its own daemon? Add `--rootless` (see below).

```bash
git clone https://github.com/izrafilcst/llm-kali-mcp.git
cd llm-kali-mcp
./scripts/setup.sh                 # Kali "headless" profile (13.6 GB image)
./scripts/setup.sh --everything    # every Kali tool: ~14 GB download, 63 GB image
```

`setup.sh` checks free disk space, builds the image with a progress bar, starts both containers,
waits for the Juice Shop, runs `scripts/doctor.sh` and prints the MCP client configuration.

```text
Download [████████████████████░░░░░░░░░░░░░░░░░░░░]  50%  1.0 GB / 2.1 GB  49.6 MB/s  ETA 00:21
Install  [████░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░]  10%  181/1807 packages
```

(The download line is an approximation drawn from apt's log; the final line uses apt's own
figures: `download: 2.1 GB in 00:48 (apt reports 43.3 MB/s)`.)

### Options

| Option | Effect |
| --- | --- |
| *(none)* | `kali-linux-headless` profile, internet access for Kali **on**, `run_shell` **off** |
| `--everything` | `kali-linux-everything`. Shortcut for `--profile everything` |
| `--profile NAME` | `core`, `headless`, `default`, `large` or `everything` (a Kali metapackage) |
| `--isolated` | Kali only reaches the Juice Shop; no internet |
| `--enable-shell` | registers the `run_shell` MCP tool (arbitrary bash in the container) |
| `--juice-port N` | host loopback port of the Juice Shop (default 3000) |
| `--rootless` | first installs a dedicated rootless Docker daemon, as a `systemd --user` service |
| `--docker-host URL` | use this Docker daemon |
| `--skip-build`, `--yes` | reuse the built image; do not ask for confirmation |

Your choices are saved in `.llm-kali-mcp.conf` and reused when you run the script again.
Plain `docker compose up` (without the script) starts the isolated, headless stack.

## Connect an MCP client

`./scripts/mcp-config.sh` prints a configuration in the usual `mcpServers` format, for example:

```json
{
  "mcpServers": {
    "kali-lab": {
      "type": "stdio",
      "command": "/usr/bin/docker",
      "args": ["compose", "--project-directory", "/path/to/llm-kali-mcp",
               "-f", "/path/to/llm-kali-mcp/compose.yaml",
               "exec", "-T", "kali", "/opt/mcp/bin/python", "-I", "/opt/kali_lab.py"]
    },
    "kali-status": { "...": "same, with /opt/kali_status.py" }
  }
}
```

Merge that into your client's MCP settings (paths and the optional `--host` come from your machine).
This project was developed with [oh-my-pi](https://github.com/can1357/oh-my-pi); the
configuration shape is the standard one, but other clients were not tried.

What the agent gets: 10 fixed tools aimed at the Juice Shop, `read_path` to browse files inside
the container, and `run_shell` only if you asked for it. Full reference with sample outputs:
[docs/tools.md](docs/tools.md).

## Verify

```bash
./scripts/doctor.sh
```

```text
Docker
  PASS  daemon reachable
  PASS  service kali is running
  PASS  service juice is running
Kali container
  PASS  hardening: user 65534, read-only root, cap_drop ALL, no-new-privileges
  PASS  tool runs: nmap --version
  ...
  PASS  internet egress works (https://example.com answers 200)
MCP kali-lab
  PASS  handshake and tools/list (11 tools)
  PASS  target_status returned 200 OK
  PASS  run_shell is not registered (default)
MCP kali-status
  PASS  resource kali://local/os-release reports Kali

18 passed, 0 failed
```

The MCP checks use [`scripts/mcp_probe.py`](scripts/mcp_probe.py), a small stdio client that
starts each server with the exact command from the configuration, so a green doctor means the
client command works too. The tool checks *run* each tool instead of just finding it: a binary
carrying file capabilities exists but fails with `EPERM` under `cap_drop: ALL`; the Dockerfile
strips those capabilities for that reason.

## Sizes and times (measured)

| Profile | Download | Image | Packages | Build (this machine) |
| --- | --- | --- | --- | --- |
| `headless` (default) | 2.1 GB in 48 s | 13.6 GB | 1,882 | about 12 min (sum of BuildKit step times) |
| `everything` | 14.0 GB in 5 min 21 s | 63.3 GB | 4,499 | about 46 min (sum of BuildKit step times) |

`core`, `default` and `large` build from the same Dockerfile but were not measured. More numbers
(tool timings, concurrency, timeouts) and how they were taken: [docs/benchmarks.md](docs/benchmarks.md).

## Rootless Docker (optional)

`./scripts/setup.sh --rootless` runs `scripts/install-rootless-docker.sh`, which downloads the
official static Docker 29.10.2 binaries (SHA-256 checked), installs them under
`~/.local/share/llm-kali-mcp` and starts a **separate** rootless daemon as the user service
`llm-kali-docker.service`. Your system Docker is untouched. Prerequisites: `uidmap`,
`slirp4netns`, `iptables`, subordinate uid/gid ranges and `systemd --user`. The script checks
each one and says what is missing. Run `loginctl enable-linger $USER` if the lab must stay up
without a login session.

## Operate

```bash
docker compose ps                         # (from the repo directory; uses the same project)
./scripts/doctor.sh                       # health check
./scripts/setup.sh --skip-build --enable-shell   # change options without rebuilding
./scripts/uninstall.sh                    # remove containers, network, volumes
./scripts/uninstall.sh --purge-image --purge-rootless   # ...and the image and the dedicated daemon
```

After the containers are recreated, an MCP client keeps a dead pipe: reconnect the two servers
in your client.

## Repository layout

```text
Dockerfile, compose.yaml, compose.egress.yaml   image and stack (egress is an override)
mcp/kali_lab.py, mcp/kali_status.py             the MCP servers that run inside the container
scripts/setup.sh                                build, start, verify, print the client config
scripts/doctor.sh, scripts/mcp_probe.py         end-to-end checks
scripts/build_progress.py                       progress bar with speed for the build
scripts/install-rootless-docker.sh, systemd/    optional dedicated rootless daemon
scripts/uninstall.sh, scripts/mcp-config.sh
docs/                                           tools, security, benchmarks, troubleshooting
examples/mcp.json                              client configuration template (paths to adapt)
```

## What was and was not tested

Tested (Debian 13, kernel 6.12, rootless Docker 29.10.2, amd64): `setup.sh` with the `headless`
profile, with and without `--enable-shell` and `--isolated`; `doctor.sh` (18/18 in each); the
`everything` build; `install-rootless-docker.sh` and `uninstall.sh --purge-rootless`; one call to
each of the 12 MCP tools through `scripts/mcp_probe.py`. An earlier version of the same server code
was used from oh-my-pi.

Not tested: profiles `core`, `default`, `large`; non-amd64; macOS and Windows; clients other than
oh-my-pi; rootful Docker; reaching your LAN from the container (see
[docs/security.md](docs/security.md)).

## License

[MIT](LICENSE). Kali Linux, Docker and OWASP Juice Shop are separate projects under their own licenses.
