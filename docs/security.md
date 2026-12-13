# Security model

This stack lets an LLM agent run offensive tools. The isolation is done by the container, not by
the MCP servers, and there is **no target scope enforcement**. Read this page before using it for
anything but the bundled Juice Shop.

## What the container enforces

Set in [`compose.yaml`](../compose.yaml), checked by `scripts/doctor.sh`:

| Control | Effect |
| --- | --- |
| `user: 65534:65534` | no root inside the container |
| `cap_drop: [ALL]` | no capabilities: no raw sockets, no `ptrace`, no mounting |
| `security_opt: no-new-privileges` | setuid binaries cannot gain privileges |
| `read_only: true` + 256 MB `/tmp` tmpfs | the image cannot be modified; scratch space is wiped on every recreate |
| internal network `lab` | in the default compose file, Kali can reach only the Juice Shop (name `juice`) |
| Juice Shop published on `127.0.0.1` only | not exposed to your network |
| no host mounts, no Docker socket in the container | the agent sees nothing of your files |

The Dockerfile also strips file capabilities (`setcap -r`) from binaries such as `nmap`: with all
capabilities dropped, a binary that carries them fails at `exec` with `EPERM`.

## What it does not enforce

- **Internet access is on by default when you use `setup.sh`.** `compose.egress.yaml` attaches
  Kali to a non-internal network. Pass `--isolated` to keep the lab-only network. With internet,
  every tool can address any host reachable from your machine.
- **`run_shell` is arbitrary command execution** inside the container (off by default,
  `--enable-shell`). Even without it, `read_path` reads any file the container user can read.
- **No scope check.** The fixed tools take paths, ports and wordlists, never a host, and they are
  bound to `juice:3000`. `run_shell` has no such limit. Nothing here compares targets against a
  bug bounty or pentest scope.
- **Your LAN may be reachable.** [INFERENCE, not tested] A container with internet access goes
  through the Docker network stack; on a rootless daemon that is `slirp4netns` NAT, which
  usually reaches private address ranges too, though it is started with
  `--disable-host-loopback` (so the host's own `127.0.0.1` services are not reachable). Test it
  from inside the container before you rely on this: `docker compose exec kali curl -m 3 http://<a LAN IP>/`.
- **Whoever can run `docker compose exec` on the host controls the container.** The MCP client
  runs exactly that command, so the account that runs your agent needs access to the Docker
  daemon. With a system (rootful) daemon that access is close to root on the host; the dedicated
  rootless daemon from `install-rootless-docker.sh` limits the blast radius to your user.

## Working with real targets

The agent's output is untrusted data: pages, headers, tool banners and files can contain text
that tries to steer the model. Do not let it widen its own scope.

If you point this at real targets:

1. Get written authorization and read the program's policy (scope, exclusions, rate limits).
2. Enforce scope **outside the model**: an egress filter or a proxy with an allowlist in front of
   the container, or tool wrappers that refuse hosts outside the list. A prompt is not a control.
3. Keep `run_shell` off unless you need it, and keep secrets (API keys, cookies of real accounts)
   out of the container and out of the conversation.
4. Keep the Kali container unprivileged. Do not add capabilities to make a tool work; use the
   unprivileged mode of the tool (`nmap -sT`).

## Reporting a vulnerability in this project

Open a private security advisory on the GitHub repository, or an issue without exploit details.
