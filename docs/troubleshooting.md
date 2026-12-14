# Troubleshooting

Start with `./scripts/doctor.sh`: each failing line names the layer that broke.

| Symptom | Cause | Fix |
| --- | --- | --- |
| `cannot reach the Docker daemon` | no daemon, wrong socket | start Docker, set `DOCKER_HOST`, or run `./scripts/setup.sh --rootless` |
| `OCI runtime create failed ... exec: "/sbin/docker-init": permission denied` | the `docker-init` binary is mode 700; the container user (65534) cannot execute it | `chmod 755` the `docker-init` next to `dockerd`. `install-rootless-docker.sh` does this |
| `nmap ... Operation not permitted` (exit 126) | the binary has file capabilities and the container has none | the Dockerfile strips them (`setcap -r`); rebuild the image. `doctor.sh` runs `nmap --version` to catch it |
| `OCI runtime create failed ... container with given ID already exists` after killing the daemon | `containerd-shim` processes of the old daemon still hold the containers | `pgrep -af containerd-shim` → kill the shims of this project, remove their directory under `runtime-runc/moby`, then `docker start` |
| MCP client shows the servers disconnected or hangs after `docker compose up` | recreating the `kali` container killed the `docker compose exec` pipes | reconnect the two servers in your client |
| `run_shell` is missing from the tool list | it is opt-in | `./scripts/setup.sh --skip-build --enable-shell`, then reconnect |
| `gateway` not healthy / `setup` waits then fails | the firewall could not be loaded (no `nft` in the kernel namespace, or the scope file is invalid) | `scripts/scope.sh logs`; `scripts/scope.sh validate` |
| doctor: `kali is in a stale namespace` | only the gateway was restarted, so Kali kept a dead network namespace (it has no network at all) | `npx llm-kali-mcp setup --skip-build`: it recreates Kali |
| everything is unreachable in `--isolated` mode | the scope file has no `allow` rule, or the target is not covered | `scope check <target>`; edit the file; `scope reload` |
| a name in scope does not resolve | no such DNS record, or a `deny` rule matches | `scope logs` shows `deny dns <name> (rule at line N)` |
| build fails in the apt step | mirror hiccup or disk full | read `build.log`; check free space on the Docker data root (`docker info -f '{{.DockerRootDir}}'`); re-run |
| `uninstall.sh --purge-rootless`: `newuidmap ... Operation not permitted` | `rootlesskit` needs the setuid `newuidmap`, which is blocked when the shell runs with `no_new_privs` | the script retries through `systemd-run --user`; or run the printed `rootlesskit rm -rf` command from a normal terminal |
| the dedicated daemon is gone after logout | no lingering | `loginctl enable-linger $USER` |
| everything fails from Kali after `--isolated` | scoped mode with an empty or narrow scope file | expected; edit `config/scope.conf`, or run `setup --skip-build --open` to go back |

## Useful commands

```bash
docker compose ps
docker compose logs -f gateway                   # decisions: allowed addresses, denied names
docker compose exec kali sh                        # a shell in the container (as 65534)
journalctl --user -u llm-kali-docker.service -n 50   # the dedicated rootless daemon
```

With a dedicated daemon, prefix Docker commands with its socket
(`DOCKER_HOST=$(cat .docker-host) docker ...`).
