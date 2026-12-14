"""MCP server running inside the Kali container.

Fixed tools that take a target (URL, host or network), plus read_path (always on) and run_shell
(opt-in, KALI_MCP_ENABLE_SHELL=1).

Scope: with SCOPE_MODE=scoped every target is checked against config/scope.conf before a tool
runs, and the network gateway enforces the same file for everything the container sends. With
SCOPE_MODE=open nothing is checked.
"""

import asyncio
import base64
import contextlib
import json
import os
import re
import signal
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlsplit

from mcp.server.fastmcp import FastMCP

sys.path.insert(0, str(Path(__file__).resolve().parent))
from scope import Scope, ScopeError, parse_port_list  # noqa: E402

SCOPE_MODE = os.environ.get("SCOPE_MODE", "open")
SCOPE_FILE = os.environ.get("SCOPE_FILE", "/etc/llm-kali-mcp/scope.conf")
SHELL_ENABLED = os.environ.get("KALI_MCP_ENABLE_SHELL", "0") == "1"
MAX_OUT = 12000
MAX_SHELL_OUT = 60000
MAX_SHELL_TIMEOUT = 900
MAX_LISTING = 2000
ANSI = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
HOST_TOKEN = re.compile(r"^[A-Za-z0-9._:/\[\]-]+$")
ENV = {
    "PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    "HOME": "/tmp",
    "TERM": "dumb",
    "LANG": "C.UTF-8",
}

server = FastMCP("kali-lab")


# --- scope ------------------------------------------------------------------------------------
def _load_scope():
    return Scope.load(SCOPE_FILE)


def _refusal(target, ports=None):
    """None if the tool may run against `target`, else the message to return instead."""
    if SCOPE_MODE != "scoped":
        return None
    try:
        allowed, reason = _load_scope().check_target(target, ports)
    except (OSError, ScopeError) as exc:
        return f"refused: the scope file {SCOPE_FILE} is unusable ({exc})"
    return None if allowed else f"refused (out of scope): {reason}"


def _http_url(url):
    """Validate a full http(s) URL; returns (url, error_message)."""
    url = url.strip()
    if re.search(r"\s", url) or url.startswith("-"):
        return None, "invalid URL: no whitespace and it must not start with '-'"
    parts = urlsplit(url)
    if parts.scheme.lower() not in ("http", "https") or not parts.hostname:
        return None, "invalid URL: use a full http:// or https:// URL"
    return url, None


# --- running processes ------------------------------------------------------------------------
def _format(code, out, err, limit):
    text = ANSI.sub("", f"exit={code}\n{out}")
    if err.strip():
        text += "\nstderr: " + err.strip()
    return text if len(text) <= limit else text[:limit] + "\n[output truncated]"


async def _spawn(argv, timeout, stdin, limit):
    """Run argv without blocking the event loop; on timeout or cancel, kill the whole group."""
    try:
        proc = await asyncio.create_subprocess_exec(
            *argv,
            stdin=subprocess.DEVNULL if stdin is None else subprocess.PIPE,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            env=ENV, cwd="/tmp", start_new_session=True,
        )
    except FileNotFoundError:
        return f"tool not found: {argv[0]}"

    def kill_group():
        with contextlib.suppress(ProcessLookupError):
            os.killpg(proc.pid, signal.SIGKILL)

    payload = None if stdin is None else stdin.encode()
    try:
        raw_out, raw_err = await asyncio.wait_for(proc.communicate(payload), timeout)
        code = proc.returncode
        note = ""
    except TimeoutError:
        kill_group()
        raw_out, raw_err = await proc.communicate()
        code = "timeout"
        note = f"timed out after {timeout}s\n"
    except asyncio.CancelledError:
        kill_group()
        raise
    out = raw_out.decode("utf-8", "replace")
    err = note + raw_err.decode("utf-8", "replace")
    return _format(code, out, err, limit)


async def _run(argv, timeout=60, stdin=None):
    return await _spawn(argv, timeout, stdin, MAX_OUT)


# --- tools ------------------------------------------------------------------------------------
@server.tool()
def scope_info() -> str:
    """Say which scope applies to this container: 'open' (no restriction) or the scope file rules."""
    if SCOPE_MODE != "scoped":
        return "mode: open. The container may reach any host; no scope file is enforced."
    try:
        scope = _load_scope()
    except (OSError, ScopeError) as exc:
        return f"mode: scoped, but the scope file {SCOPE_FILE} is unusable: {exc}"
    lines = [f"mode: scoped (file {SCOPE_FILE}); exclusions win over allow rules; names and IPs outside the allow rules are unreachable"]
    lines += [f"line {r.line}: {r.text}" for r in scope.rules] or ["(no rules: nothing is reachable)"]
    return "\n".join(lines)


@server.tool()
async def target_status(url: str) -> str:
    """Fetch a URL (HEAD-like: status line and headers only) to see whether a target answers."""
    url, error = _http_url(url)
    if error:
        return error
    if refusal := _refusal(url):
        return refusal
    return await _run(["curl", "-sS", "-D", "-", "-o", "/dev/null", "--max-time", "10", "--url", url], 15)


@server.tool()
async def http_request(
    url: str,
    method: str = "GET",
    headers: list[str] | None = None,
    data: str = "",
    cookie: str = "",
) -> str:
    """HTTP request: full http(s) URL, method, header list ("Name: value"), body and cookie."""
    url, error = _http_url(url)
    if error:
        return error
    if refusal := _refusal(url):
        return refusal
    argv = ["curl", "-sS", "-i", "--max-time", "20", "--path-as-is", "-X", method.upper(), "--url", url]
    for header in headers or []:
        argv += ["-H", header]
    if data:
        argv += ["--data-binary", data]
    if cookie:
        argv += ["-b", cookie]
    return await _run(argv, 30)


@server.tool()
async def raw_http(host: str, port: int, request: str) -> str:
    """Send a literal HTTP request over netcat to host:port, for protocol-level tests."""
    if not HOST_TOKEN.match(host) or host.startswith("-") or "/" in host or not (1 <= int(port) <= 65535):
        return "invalid host or port"
    if "\x00" in request or len(request) > 4096:
        return "invalid request: up to 4096 bytes, no NUL"
    if refusal := _refusal(f"{host}:{int(port)}"):
        return refusal
    if not request.endswith("\r\n\r\n"):
        request += "\r\n\r\n"
    return await _run(["nc", "-w", "8", host, str(int(port))], 12, stdin=request)


@server.tool()
async def nmap_scan(target: str, ports: str = "80,443") -> str:
    """TCP connect scan (-sT) of a host, IP or network on the given ports ('80,443', '1-1024')."""
    if not HOST_TOKEN.match(target) or target.startswith("-"):
        return "invalid target: a host name, IP address or network"
    if not re.fullmatch(r"[0-9,\- ]{1,64}", ports):
        return "invalid ports: use digits, commas and hyphens"
    try:
        port_list = parse_port_list(ports.replace(" ", ""))
    except ScopeError as exc:
        return f"invalid ports: {exc}"
    if refusal := _refusal(target, port_list):
        return refusal
    return await _run(
        ["nmap", "-sT", "-Pn", "-p", ports.replace(" ", ""), "--host-timeout", "60s", "--", target], 90
    )


@server.tool()
async def nikto_scan(url: str) -> str:
    """Web server configuration scan of an http(s) URL (nikto, 90 s cap)."""
    url, error = _http_url(url)
    if error:
        return error
    if refusal := _refusal(url):
        return refusal
    return await _run(["nikto", "-host", url, "-maxtime", "90s", "-nointeractive"], 130)


@server.tool()
async def whatweb_scan(url: str) -> str:
    """Technology fingerprint of an http(s) URL."""
    url, error = _http_url(url)
    if error:
        return error
    if refusal := _refusal(url):
        return refusal
    return await _run(["whatweb", "-a", "3", "--no-errors", url], 60)


@server.tool()
async def dir_fuzz(
    url: str,
    wordlist: str = "/usr/share/dirb/wordlists/common.txt",
    extensions: str = "",
    match_codes: str = "200,204,301,302,307,401,403,405,500",
    filter_size: str = "",
) -> str:
    """Path force-browsing with ffuf under a base URL; -ac drops single-page-app catch-all answers."""
    url, error = _http_url(url)
    if error:
        return error
    if refusal := _refusal(url):
        return refusal
    argv = [
        "ffuf", "-s", "-ac", "-u", url.rstrip("/") + "/FUZZ", "-w", wordlist,
        "-t", "20", "-timeout", "5", "-mc", match_codes,
    ]
    if extensions:
        argv += ["-e", extensions]
    if filter_size:
        argv += ["-fs", filter_size]
    return await _run(argv, 240)


@server.tool()
async def sqlmap_scan(url: str, data: str = "", parameter: str = "", level: int = 1, risk: int = 1) -> str:
    """SQL injection detection with sqlmap on a full URL (with query string) (level 1-5, risk 1-3)."""
    url, error = _http_url(url)
    if error:
        return error
    if refusal := _refusal(url):
        return refusal
    argv = [
        "sqlmap", "-u", url, "--batch",
        "--level", str(max(1, min(int(level), 5))),
        "--risk", str(max(1, min(int(risk), 3))),
        "--output-dir", "/tmp/sqlmap", "--timeout", "15", "--retries", "1",
    ]
    if data:
        argv += ["--data", data]
    if parameter:
        argv += ["-p", parameter]
    return await _run(argv, 300)


@server.tool()
def decode_jwt(token: str) -> str:
    """Decode the header and payload of a JWT without verifying the signature."""
    parts = token.strip().split(".")
    if len(parts) < 2:
        return "does not look like a JWT"
    out = []
    for name, segment in zip(("header", "payload"), parts[:2]):
        padded = segment + "=" * (-len(segment) % 4)
        try:
            value = json.loads(base64.urlsafe_b64decode(padded))
            out.append(f"{name}: " + json.dumps(value, ensure_ascii=False))
        except Exception as exc:  # best-effort decoding
            out.append(f"{name}: failed to decode ({exc})")
    return "\n".join(out)


@server.tool()
def read_path(path: str, offset: int = 0, limit: int = 20000) -> str:
    """List a directory or read a file inside the Kali container, at any path.

    Examples: /usr/share/wordlists, /usr/share/nmap/scripts, /usr/share/sqlmap,
    /usr/share/doc/<package>. For a file, returns `limit` bytes (max 60000) from
    `offset`, with the total size and the next offset to continue reading.
    """
    target = Path(path)
    try:
        if target.is_dir():
            names = sorted(entry.name + ("/" if entry.is_dir() else "") for entry in target.iterdir())
            shown = names[:MAX_LISTING]
            tail = f"\n[+{len(names) - MAX_LISTING} entries omitted]" if len(names) > MAX_LISTING else ""
            return f"{target} ({len(names)} entries)\n" + "\n".join(shown) + tail
        limit = max(1, min(int(limit), MAX_SHELL_OUT))
        offset = max(0, int(offset))
        size = target.stat().st_size
        with target.open("rb") as handle:
            handle.seek(offset)
            chunk = handle.read(limit)
    except OSError as exc:
        return f"error: {exc}"
    end = offset + len(chunk)
    note = f"next offset: {end}" if end < size else "end of file"
    return f"{target} ({size} bytes, offset {offset}-{end}, {note})\n" + chunk.decode("utf-8", "replace")


@server.tool()
async def toolkit_versions() -> str:
    """Versions of the fixed tools installed in the Kali container."""
    commands = {
        "curl": ["curl", "--version"],
        "nmap": ["nmap", "--version"],
        "nikto": ["nikto", "-Version"],
        "sqlmap": ["sqlmap", "--version"],
        "ffuf": ["ffuf", "-V"],
        "whatweb": ["whatweb", "--version"],
    }
    lines = []
    for name, argv in commands.items():
        body = (await _run(argv, 20)).splitlines()
        head = next((line.strip() for line in body if line.strip() and not line.startswith("exit=")), "")
        lines.append(f"{name}: {head[:110]}")
    return "\n".join(lines)


if SHELL_ENABLED:

    @server.tool()
    async def run_shell(command: str, timeout: int = 120) -> str:
        """Run a bash command in the Kali container (any installed tool).

        Only registered when the container starts with KALI_MCP_ENABLE_SHELL=1. In scoped mode the
        network gateway still blocks everything outside the scope file, but the per-target checks
        of the other tools do not apply to commands you type here.
        Runs as an unprivileged user with no capabilities on a read-only root: write to
        /tmp (256 MB tmpfs); scans that need raw sockets (nmap -sS) do not work, use -sT.
        On timeout (max 900 s) the whole process group is killed. Output is capped at
        60000 characters; for more, write to /tmp and page through it with read_path.
        """
        timeout = max(1, min(int(timeout), MAX_SHELL_TIMEOUT))
        return await _spawn(["bash", "-c", command], timeout, None, MAX_SHELL_OUT)


if __name__ == "__main__":
    server.run(transport="stdio")
