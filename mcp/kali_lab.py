"""MCP server running inside the Kali container.

Fixed tools aimed at one lab target (TARGET_HOST:TARGET_PORT, default the bundled
Juice Shop), plus read_path (always on) and run_shell (opt-in, KALI_MCP_ENABLE_SHELL=1).
"""

import asyncio
import base64
import contextlib
import json
import os
import re
import signal
import subprocess
from pathlib import Path

from mcp.server.fastmcp import FastMCP

HOST = os.environ.get("TARGET_HOST", "juice")
PORT = os.environ.get("TARGET_PORT", "3000")
BASE = f"http://{HOST}:{PORT}"
SHELL_ENABLED = os.environ.get("KALI_MCP_ENABLE_SHELL", "0") == "1"
MAX_OUT = 12000
MAX_SHELL_OUT = 60000
MAX_SHELL_TIMEOUT = 900
MAX_LISTING = 2000
ANSI = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
ENV = {
    "PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    "HOME": "/tmp",
    "TERM": "dumb",
    "LANG": "C.UTF-8",
}

server = FastMCP("kali-lab")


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


@server.tool()
async def target_status() -> str:
    """Reach the lab target and return the status line and headers of its root page."""
    return await _run(["curl", "-sS", "-D", "-", "-o", "/dev/null", "--max-time", "10", BASE + "/"], 15)


@server.tool()
async def http_request(
    path: str = "/",
    method: str = "GET",
    headers: list[str] | None = None,
    data: str = "",
    cookie: str = "",
) -> str:
    """HTTP request to the lab target: path, method, header list ("Name: value"), body, cookie."""
    if not path.startswith("/"):
        path = "/" + path
    argv = ["curl", "-sS", "-i", "--max-time", "20", "--path-as-is", "-X", method.upper(), BASE + path]
    for header in headers or []:
        argv += ["-H", header]
    if data:
        argv += ["--data-binary", data]
    if cookie:
        argv += ["-b", cookie]
    return await _run(argv, 30)


@server.tool()
async def raw_http(request: str) -> str:
    """Literal HTTP request over netcat to the lab target, for protocol-level tests."""
    if "\x00" in request or len(request) > 4096:
        return "invalid request: up to 4096 bytes, no NUL"
    if not request.endswith("\r\n\r\n"):
        request += "\r\n\r\n"
    return await _run(["nc", "-w", "8", HOST, PORT], 12, stdin=request)


@server.tool()
async def nmap_scan(ports: str = "3000") -> str:
    """TCP connect scan (-sT) of the given ports on the lab target."""
    if not re.fullmatch(r"[0-9,\- ]{1,64}", ports):
        return "invalid ports: use digits, commas and hyphens"
    return await _run(["nmap", "-sT", "-Pn", "-p", ports.replace(" ", ""), "--host-timeout", "60s", HOST], 90)


@server.tool()
async def nikto_scan() -> str:
    """Web server configuration scan of the lab target (nikto, 90 s cap)."""
    return await _run(["nikto", "-host", BASE, "-maxtime", "90s", "-nointeractive"], 130)


@server.tool()
async def whatweb_scan() -> str:
    """Technology fingerprint of the lab target."""
    return await _run(["whatweb", "-a", "3", "--no-errors", BASE], 60)


@server.tool()
async def dir_fuzz(
    wordlist: str = "/usr/share/dirb/wordlists/common.txt",
    extensions: str = "",
    match_codes: str = "200,204,301,302,307,401,403,405,500",
    filter_size: str = "",
) -> str:
    """Path force-browsing with ffuf; -ac drops the catch-all response of single-page apps."""
    argv = [
        "ffuf", "-s", "-ac", "-u", BASE + "/FUZZ", "-w", wordlist,
        "-t", "20", "-timeout", "5", "-mc", match_codes,
    ]
    if extensions:
        argv += ["-e", extensions]
    if filter_size:
        argv += ["-fs", filter_size]
    return await _run(argv, 240)


@server.tool()
async def sqlmap_scan(path: str = "/", data: str = "", parameter: str = "", level: int = 1, risk: int = 1) -> str:
    """SQL injection detection against the lab target with sqlmap (level 1-5, risk 1-3)."""
    if not path.startswith("/"):
        path = "/" + path
    argv = [
        "sqlmap", "-u", BASE + path, "--batch",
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
        """Run a bash command in the Kali container (any installed tool, no target restriction).

        Only registered when the container starts with KALI_MCP_ENABLE_SHELL=1.
        Runs as an unprivileged user with no capabilities on a read-only root: write to
        /tmp (256 MB tmpfs); scans that need raw sockets (nmap -sS) do not work, use -sT.
        On timeout (max 900 s) the whole process group is killed. Output is capped at
        60000 characters; for more, write to /tmp and page through it with read_path.
        """
        timeout = max(1, min(int(timeout), MAX_SHELL_TIMEOUT))
        return await _spawn(["bash", "-c", command], timeout, None, MAX_SHELL_OUT)


if __name__ == "__main__":
    server.run(transport="stdio")
