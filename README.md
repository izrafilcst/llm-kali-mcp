# llm-kali-mcp

A Kali Linux container wired to an LLM agent through the [Model Context Protocol](https://modelcontextprotocol.io),
with an optional **scope file** that limits what the container can reach, and a one-line installer for
many MCP clients (Claude Code, Cursor, VS Code, Codex CLI, Gemini CLI, oh-my-pi, ...).

> **Authorized use only.** This project gives an LLM agent offensive security tools. Test only systems you
> own or have written permission to test, and follow the program's rules. Read
> [docs/security.md](docs/security.md): the scope file is a technical control with real limits, not a
> substitute for authorization.

```mermaid
flowchart LR
    client["MCP client<br/>(LLM agent)"] -- "stdio via<br/>docker compose exec" --> kali
    subgraph docker["Docker (your daemon or a dedicated rootless one)"]
        gw["gateway container<br/>nftables + filtering DNS<br/>holds CAP_NET_ADMIN"]
        kali["kali container<br/>kali_lab.py · kali_status.py<br/>user 65534 · read-only root · no capabilities"]
        kali -. "shares the network namespace" .- gw
    end
    gw -- "open: everything<br/>scoped: only config/scope.conf" --> net(("internet / targets"))
    cfg["config/scope.conf"] -. "read-only" .-> gw
```

## Quick start

Requirements: Linux x86_64, Docker with the `compose` plugin (v2), Node 18+ (for the installer), `python3`, `curl`.

```bash
npx llm-kali-mcp setup                    # Kali "headless" profile (13.6 GB image), open network
npx llm-kali-mcp setup --isolated         # only what config/scope.conf allows is reachable
npx llm-kali-mcp setup --everything       # every Kali tool: ~14 GB download, 63 GB image
npx llm-kali-mcp install --client cursor  # register the MCP servers in a client (see below)
```

The package is on npm: https://www.npmjs.com/package/llm-kali-mcp. No registry access? `npx github:izrafilcst/llm-kali-mcp setup` runs the same thing from GitHub, and
`git clone` + `./scripts/setup.sh` works without Node at all.

`setup` copies the lab to `~/.local/share/llm-kali-mcp/lab`, checks free disk space, builds the images
with a progress bar, starts the containers, runs `doctor` and prints the MCP client configuration.

```text
Download [████████████████████░░░░░░░░░░░░░░░░░░░░]  50%  1.0 GB / 2.1 GB  49.6 MB/s  ETA 00:21
Install  [████░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░]  10%  181/1807 packages
```

(The download line is an approximation drawn from apt's log; the final line uses apt's own
figures: `download: 2.1 GB in 00:48 (apt reports 43.3 MB/s)`.)

### `setup` options

| Option | Effect |
| --- | --- |
| *(none)* | `kali-linux-headless`, **open** network, `run_shell` off |
| `--everything` / `--profile NAME` | `kali-linux-everything`, or `core`, `headless`, `default`, `large` |
| `--isolated` | **scoped** network: only [config/scope.conf](docs/scope.md) is reachable. An empty file means nothing is |
| `--config-dir DIR` | where `scope.conf` lives (default: the lab's `config/`) |
| `--enable-shell` | registers the `run_shell` MCP tool (arbitrary bash in the container) |
| `--rootless` | first installs a dedicated rootless Docker daemon as a `systemd --user` service |
| `--docker-host URL` | use this Docker daemon |
| `--skip-build`, `--yes` | reuse built images; do not ask for confirmation |

Your choices are saved in the lab directory and reused on the next run.

## The scope file

`--isolated` turns the scope file into an enforced boundary. Put your authorized targets in
`config/scope.conf`:

```text
allow example.com                  # exactly this host
allow *.example.net                # any subdomain, not example.net itself
allow 203.0.113.0/24               # a network
allow api.example.org ports=443    # only these ports
deny  admin.example.net            # exclusions always win
```

```bash
npx llm-kali-mcp scope edit                      # edit, validate
npx llm-kali-mcp scope check https://example.com # would this be allowed? (also: host, IP, CIDR, ports)
npx llm-kali-mcp scope reload                    # apply without restarting anything
npx llm-kali-mcp scope logs                      # which names were denied, which addresses were allowed
```

It is enforced twice: the MCP tools refuse out-of-scope targets with a message, and a separate gateway
container, whose firewall Kali cannot change, drops every packet that does not go to an in-scope address.
Names that are out of scope do not resolve. Details, the exact semantics and **the limits** (shared CDN
addresses, for one) are in [docs/scope.md](docs/scope.md) and [docs/security.md](docs/security.md).

## Connect an MCP client

```bash
npx llm-kali-mcp clients                          # supported clients, and which look installed
npx llm-kali-mcp install --client cursor          # one client
npx llm-kali-mcp install --client claude-code,codex-cli,gemini-cli --yes
npx llm-kali-mcp install --client all --dry-run   # every detected client; show, write nothing
npx llm-kali-mcp remove --client cursor
npx llm-kali-mcp config                           # the generic {"mcpServers": ...} JSON for any other client
```

| Client id | Notes |
| --- | --- |
| `claude-code`, `cursor`, `gemini-cli`, `omp`, `copilot-cli`, `continue` | vendor docs read |
| `claude-desktop`, `vscode`, `windsurf`, `codex-cli`, `zed`, `opencode` | docs read, with `[unverified]` parts |
| `cline` | third-party sources only |
| `generic` | prints the standard JSON |

`install` merges into the client's existing file: it keeps your other servers and settings, writes a
`<file>.bak-<time>` backup first, is idempotent, and when a file cannot be edited safely (comments in a
JSON file, TOML it does not understand) it writes nothing and prints what to paste. **Only Codex CLI was run against this installer** (see below); the other clients' paths and formats come from their
documentation and are covered by unit tests only. Per-client sources and caveats: [docs/clients.md](docs/clients.md).

What the agent gets: tools that take a target (URL, host or network), `read_path` to browse files inside the
container, `scope_info`, and `run_shell` only if you asked for it. Reference with sample outputs:
[docs/tools.md](docs/tools.md).

### Example: Codex CLI

```bash
npx llm-kali-mcp setup --isolated         # with `allow example.com` in config/scope.conf
npx llm-kali-mcp install --client codex-cli --yes
codex mcp list                            # kali-lab and kali-status appear
codex exec --skip-git-repo-check \
  -c 'mcp_servers.kali-lab.default_tools_approval_mode="approve"' \
  "Use the kali-lab server: scope_info, then target_status of https://example.com/ and https://example.org/"
```

Result: `scope_info` reports `mode: scoped`, `example.com` returns `HTTP/2 200`, and `example.org` returns
`refused (out of scope)`. Without the `default_tools_approval_mode` override, `codex exec` blocks every MCP call
("requires approval, but approval policy is never"); in interactive Codex you approve each call, or you can set
`default_tools_approval_mode` for the server in `config.toml` yourself. The installer does not set it: that is a
trust decision, and these tools run scans.

## Verify

```bash
npx llm-kali-mcp doctor
```

```text
Docker (mode: scoped)
  PASS  daemon reachable
  PASS  service gateway is running
  PASS  gateway is healthy (firewall loaded, DNS filter listening)
Kali container
  PASS  hardening: user 65534, read-only root, cap_drop ALL, no-new-privileges
  PASS  network: kali is in the gateway's current namespace
  PASS  no capabilities held (CapEff is zero, so the firewall cannot be changed from Kali)
  ...
Network (scoped)
  PASS  gateway drops by default (output chain policy drop)
  PASS  in-scope site answers (https://example.com): the network is alive
  PASS  out-of-scope name does not resolve (example.net)
  PASS  out-of-scope IP is unreachable (1.1.1.1:443)
  PASS  DNS cannot bypass the filter (8.8.8.8:53 is unreachable)
MCP kali-lab
  PASS  handshake and tools/list (12 tools)
  ...
28 passed, 0 failed, 0 skipped
```

The MCP checks use [`scripts/mcp_probe.py`](scripts/mcp_probe.py), a small stdio client that starts each
server with the exact command from the configuration, so a green doctor means the client command works too.
The tool checks *run* each tool instead of just finding it: a binary carrying file capabilities exists but
fails with `EPERM` under `cap_drop: ALL`; the Dockerfile strips those capabilities for that reason. In
scoped mode the network checks are mostly negative, so the doctor also proves the network is alive by
reaching the first plain host in your scope.

## Sizes and times (measured)

| Profile | Download | Image | Packages | Build (this machine) |
| --- | --- | --- | --- | --- |
| `headless` (default) | 2.1 GB in 48 s | 13.6 GB | 1,882 | about 12 min (sum of BuildKit step times) |
| `everything` | 14.0 GB in 5 min 21 s | 63.3 GB | 4,499 | about 46 min (sum of BuildKit step times) |

`core`, `default` and `large` build from the same Dockerfile; `core` was only built in CI.
More numbers and how they were taken: [docs/benchmarks.md](docs/benchmarks.md).

## Rootless Docker (optional)

`setup --rootless` runs `scripts/install-rootless-docker.sh`, which downloads the official static Docker
29.10.2 binaries (SHA-256 checked), installs them under `~/.local/share/llm-kali-mcp/docker` and starts a
**separate** rootless daemon as the user service `llm-kali-docker.service`. Your system Docker is untouched.
Prerequisites: `uidmap`, `slirp4netns`, `iptables`, subordinate uid/gid ranges and `systemd --user`; the
script checks each one. Run `loginctl enable-linger $USER` if the lab must stay up without a login session.

## Operate

```bash
npx llm-kali-mcp doctor
npx llm-kali-mcp setup --skip-build --enable-shell   # change options without rebuilding
npx llm-kali-mcp down                                # remove containers, network, volumes (scope.conf is kept)
npx llm-kali-mcp down --purge-image --purge-rootless # ...and the images and the dedicated daemon
```

After the containers are recreated, an MCP client keeps a dead pipe: reconnect its servers. If only the
gateway restarts, Kali is left in a dead network namespace (no network at all, so it fails closed);
`doctor` flags it and `setup --skip-build` repairs it.

## Repository layout

```text
bin/cli.js, lib/clients.js                      the npx CLI and the per-client config editor (no dependencies)
Dockerfile, compose.yaml                        Kali image and the two-container stack
gateway/                                        firewall + filtering DNS container
mcp/kali_lab.py, kali_status.py, scope.py       MCP servers (in the Kali container) and the scope parser
scripts/                                        setup, doctor, scope, mcp_probe, build_progress, rootless install, uninstall
config/scope.example.conf                       scope file template
docs/                                           tools, scope, security, clients, benchmarks, troubleshooting
test/                                           node --test (clients, package contents) and unittest (scope, gateway)
```

## What was and was not tested

Tested (Debian 13, kernel 6.12, rootless Docker 29.10.2, amd64): `setup` in open and `--isolated` modes with
the `core` profile through the CLI, `npx` from a packed tarball, `doctor` (20 checks open, 28 scoped), scope
enforcement from inside the container (name, IPv4, IPv6, DNS bypass, `deny`, reload, invalid file), gateway
restart and daemon restart, `install`/`remove` against temporary directories, `install --client codex-cli` into a real Codex CLI 0.177.1 that then called the MCP tools (see below), `headless` and `everything`
builds, rootless install and uninstall, 210 + 3 Node tests and 25 Python tests.

Not tested: MCP clients other than Codex CLI running against this installer; profiles `default` and `large`; non-amd64; macOS
and Windows (the scripts need bash and Docker; Windows needs WSL); rootful Docker; reaching your LAN from the container (see [docs/security.md](docs/security.md)).

## License

[MIT](LICENSE). Kali Linux and Docker are separate projects under their own licenses.
