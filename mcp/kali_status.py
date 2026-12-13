from pathlib import Path

from mcp.server.fastmcp import FastMCP

server = FastMCP("kali-status")


@server.resource("kali://local/os-release", mime_type="text/plain")
def os_release() -> str:
    """Identification and version of the running distribution."""
    return Path("/etc/os-release").read_text(encoding="utf-8")


if __name__ == "__main__":
    server.run(transport="stdio")
