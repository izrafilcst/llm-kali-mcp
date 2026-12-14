# Security model

This stack lets an LLM agent run offensive tools. Isolation is done by containers and a firewall, not by the
MCP servers. Read this page before using it against anything you did not build yourself.

## What the containers enforce

Set in [`compose.yaml`](../compose.yaml), checked by `scripts/doctor.sh`:

| Control | Effect |
| --- | --- |
| `user: 65534:65534` | no root inside the Kali container |
| `cap_drop: [ALL]` | no capabilities in Kali: no raw sockets, no `ptrace`, no mounting, and no way to change the firewall |
| `security_opt: no-new-privileges` | setuid binaries cannot gain privileges |
| `read_only: true` + 256 MB `/tmp` tmpfs | the image cannot be modified; scratch space is wiped on every recreate |
| no host mounts, no Docker socket | Kali sees nothing of your files (only the read-only scope file and `resolv.conf`) |
| shared network namespace with the gateway | the firewall and the DNS resolver Kali uses belong to the gateway, which holds `CAP_NET_ADMIN` and `CAP_NET_BIND_SERVICE` only |
| gateway: read-only root, `no-new-privileges`, no published ports | it exposes nothing to your network |

The Dockerfile strips file capabilities (`setcap -r`) from binaries such as `nmap`: with all capabilities
dropped, a binary that carries them fails at `exec` with `EPERM`.

## Open mode and scoped mode

- **Open** (the default of `setup`): the container can reach whatever your machine can. No scope is applied.
- **Scoped** (`setup --isolated`): the gateway drops everything except what [`config/scope.conf`](scope.md)
  allows, and out-of-scope names do not resolve. Verified from inside the container: out-of-scope names,
  IPv4 and IPv6 literals, a direct query to 8.8.8.8 and to the internal resolver all fail, a `deny` rule beats
  an `allow`, `reload` applies new rules, and an invalid file leaves the old rules in place.

## What it does not enforce

- **Shared addresses.** The firewall sees addresses. If an in-scope name sits on a CDN or shared host, every
  site on those addresses is reachable by supplying the address and a `Host` header or SNI. Measured: with
  `example.com` in scope, `curl --resolve example.org:443:<example.com's address>` returned 200. See
  [scope.md](scope.md). Do not read the scope file as "only these domains".
- **`run_shell` is arbitrary command execution** inside the container (off by default, `--enable-shell`). In
  scoped mode the network is still limited, but the per-target checks of the other tools do not apply to it.
  Even without it, `read_path` reads any file the container user can read.
- **Open mode has no scope.** Nothing here compares targets against a bug bounty or pentest scope unless you
  use `--isolated` and keep the file correct.
- **Your LAN may be reachable in open mode.** [INFERENCE, not tested] With a rootless daemon the traffic goes
  through `slirp4netns` NAT, which usually reaches private ranges too (it is started with
  `--disable-host-loopback`, so the host's own `127.0.0.1` services are not reachable). In scoped mode private
  ranges are blocked unless you allow them. Test from inside the container before relying on it.
- **Whoever can run `docker compose exec` on the host controls the container.** The MCP client runs exactly that
  command, so the account that runs your agent needs access to the Docker daemon. With a system (rootful)
  daemon that is close to root on the host; the dedicated rootless daemon from `install-rootless-docker.sh`
  limits the blast radius to your user.
- **A gateway restart strands Kali without network** (it fails closed). `doctor` flags it; `setup --skip-build`
  recreates Kali.

## Working with real targets

The agent's output is untrusted data: pages, headers, tool banners and files can contain text that tries to
steer the model. Do not let it widen its own scope, and do not give it write access to `config/scope.conf`
(the container sees it read-only; keep the file out of the agent's reach on the host too).

1. Get written authorization and read the program's policy (scope, exclusions, rate limits).
2. Use `--isolated` and write the scope file from that policy. Run `scope check` on each target.
3. Keep `run_shell` off unless you need it, and keep secrets (API keys, cookies of real accounts) out of the
   container and out of the conversation.
4. Keep the Kali container unprivileged. Do not add capabilities to make a tool work; use the unprivileged mode
   of the tool (`nmap -sT`).

## Reporting a vulnerability in this project

Open a private security advisory on the GitHub repository, or an issue without exploit details.
