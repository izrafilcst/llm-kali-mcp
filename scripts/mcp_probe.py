#!/usr/bin/env python3
"""Minimal MCP client used by doctor.sh and CI.

Starts a stdio MCP server (the command after "--"), performs the handshake, lists tools and
resources, and can call a tool or read a resource. Prints one JSON object on stdout.

  mcp_probe.py [--call TOOL JSON_ARGS] [--read URI] -- docker compose ... exec -T kali ...
"""

import argparse
import json
import queue
import subprocess
import sys
import threading

PROTOCOL = "2025-06-18"


class Client:
    def __init__(self, argv):
        self.proc = subprocess.Popen(
            argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, bufsize=1
        )
        self.lines = queue.Queue()
        threading.Thread(target=self._pump, daemon=True).start()
        self.next_id = 0

    def _pump(self):
        for line in self.proc.stdout:
            self.lines.put(line)
        self.lines.put(None)

    def send(self, message):
        self.proc.stdin.write(json.dumps(message) + "\n")
        self.proc.stdin.flush()

    def request(self, method, params=None, timeout=30):
        self.next_id += 1
        wanted = self.next_id
        self.send({"jsonrpc": "2.0", "id": wanted, "method": method, "params": params or {}})
        while True:
            try:
                line = self.lines.get(timeout=timeout)
            except queue.Empty:
                raise TimeoutError(f"no response to {method} within {timeout}s") from None
            if line is None:
                raise EOFError(f"server exited before answering {method}")
            try:
                message = json.loads(line)
            except json.JSONDecodeError:
                continue
            if message.get("id") == wanted:
                if "error" in message:
                    raise RuntimeError(f"{method}: {message['error']}")
                return message["result"]

    def close(self):
        try:
            self.proc.stdin.close()
            self.proc.wait(timeout=5)
        except Exception:
            self.proc.kill()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--call", nargs=2, metavar=("TOOL", "JSON_ARGS"))
    parser.add_argument("--read", metavar="URI")
    parser.add_argument("--timeout", type=int, default=60)
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    argv = args.command[1:] if args.command[:1] == ["--"] else args.command
    if not argv:
        parser.error("missing server command after --")

    result = {"ok": False}
    client = Client(argv)
    try:
        init = client.request(
            "initialize",
            {"protocolVersion": PROTOCOL, "capabilities": {}, "clientInfo": {"name": "mcp_probe", "version": "1"}},
            args.timeout,
        )
        client.send({"jsonrpc": "2.0", "method": "notifications/initialized"})
        result["server"] = init.get("serverInfo", {}).get("name")
        result["tools"] = [t["name"] for t in client.request("tools/list", timeout=args.timeout).get("tools", [])]
        result["resources"] = [
            r["uri"] for r in client.request("resources/list", timeout=args.timeout).get("resources", [])
        ]
        if args.call:
            name, raw = args.call
            reply = client.request("tools/call", {"name": name, "arguments": json.loads(raw)}, args.timeout)
            result["call_text"] = "".join(c.get("text", "") for c in reply.get("content", []))
            result["call_is_error"] = bool(reply.get("isError"))
        if args.read:
            reply = client.request("resources/read", {"uri": args.read}, args.timeout)
            result["read_text"] = "".join(c.get("text", "") for c in reply.get("contents", []))
        result["ok"] = True
    except Exception as exc:  # report instead of crashing: doctor.sh prints the reason
        result["error"] = f"{type(exc).__name__}: {exc}"
    finally:
        client.close()
    print(json.dumps(result))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
