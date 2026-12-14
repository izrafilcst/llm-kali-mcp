#!/usr/bin/env python3
"""Egress gateway for the Kali container.

The Kali container joins this container's network namespace (compose `network_mode:
service:gateway`). Kali has no capabilities, so it cannot change the firewall that lives in
that namespace; this process, which has CAP_NET_ADMIN, owns it.

SCOPE_MODE=scoped  nftables drops every outgoing packet except to addresses that the scope file
                   allows: static IPs/networks, plus the addresses of in-scope names, learned from
                   a filtering DNS forwarder (names out of scope get NXDOMAIN).
SCOPE_MODE=open    nothing is filtered; DNS is forwarded as is.

SIGHUP re-reads the scope file and swaps the ruleset atomically.
"""

import ipaddress
import os
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from scope import Scope, ScopeError  # noqa: E402

MODE = os.environ.get("SCOPE_MODE", "open")
SCOPE_FILE = os.environ.get("SCOPE_FILE", "/etc/llm-kali-mcp/scope.conf")
LISTEN = os.environ.get("DNS_LISTEN", "127.0.0.1")
LISTEN_PORT = int(os.environ.get("DNS_PORT", "53"))
UPSTREAM = (os.environ.get("DNS_UPSTREAM", "127.0.0.11"), 53)
READY_FILE = os.environ.get("READY_FILE", "/run/ready")
FW_MARK = 1                   # packets from this process to the upstream resolver carry this mark
ELEMENT_TIMEOUT = "1h"        # how long a resolved address stays allowed
REFRESH_AFTER = 20 * 60       # re-add an address that was last added more than this many seconds ago
TABLE = "llmscope"


def log(message):
    print(time.strftime("%H:%M:%S"), message, flush=True)


# --- DNS wire helpers ---------------------------------------------------------------------------
def read_name(packet, offset):
    """Return (name, offset_after_name). Follows compression pointers."""
    labels, end, hops = [], None, 0
    while True:
        length = packet[offset]
        if length & 0xC0 == 0xC0:
            if end is None:
                end = offset + 2
            offset = ((length & 0x3F) << 8) | packet[offset + 1]
            hops += 1
            if hops > 20:
                raise ValueError("compression loop")
            continue
        if length == 0:
            offset += 1
            break
        labels.append(packet[offset + 1 : offset + 1 + length].decode("ascii", "replace"))
        offset += 1 + length
    return ".".join(labels), (end if end is not None else offset)


def parse_query(packet):
    """Return (qname, qtype, question_end) for a standard one-question query, else None."""
    if len(packet) < 17:
        return None
    _id, flags, qdcount, *_ = struct.unpack("!HHHHHH", packet[:12])
    if flags & 0x8000 or (flags >> 11) & 0xF != 0 or qdcount != 1:
        return None
    name, offset = read_name(packet, 12)
    qtype, _qclass = struct.unpack("!HH", packet[offset : offset + 4])
    return name, qtype, offset + 4


def error_response(packet, question_end, rcode):
    ident, flags = struct.unpack("!HH", packet[:4])
    flags = 0x8000 | (flags & 0x0100) | 0x0080 | rcode  # QR, keep RD, RA, rcode
    return struct.pack("!HHHHHH", ident, flags, 1, 0, 0, 0) + packet[12:question_end]


def answer_addresses(response):
    """A/AAAA records in the answer section: list of (ip_string, ttl)."""
    found = []
    try:
        _id, flags, qdcount, ancount, *_ = struct.unpack("!HHHHHH", response[:12])
        if flags & 0xF != 0:
            return found
        offset = 12
        for _ in range(qdcount):
            _name, offset = read_name(response, offset)
            offset += 4
        for _ in range(ancount):
            _name, offset = read_name(response, offset)
            rtype, _rclass, ttl, rdlength = struct.unpack("!HHIH", response[offset : offset + 10])
            rdata = response[offset + 10 : offset + 10 + rdlength]
            offset += 10 + rdlength
            if rtype == 1 and rdlength == 4:
                found.append((socket.inet_ntop(socket.AF_INET, rdata), ttl))
            elif rtype == 28 and rdlength == 16:
                found.append((socket.inet_ntop(socket.AF_INET6, rdata), ttl))
    except (IndexError, struct.error, ValueError):
        pass
    return found


# --- nftables ---------------------------------------------------------------------------------
def _elements(networks):
    return ", ".join(str(n) for n in networks)


def build_ruleset(scope):
    """The nft script that enforces `scope`. Deny and static rules are baked in; resolved
    addresses are added later to the allow sets."""
    deny = {4: [], 6: []}
    static = {4: [], 6: []}
    port_rules = []     # (action, family, network, ports)
    for rule in scope.of("deny", "network"):
        if rule.ports:
            port_rules.append(("reject", rule.value.version, rule.value, sorted(rule.ports)))
        else:
            deny[rule.value.version].append(rule.value)
    for rule in scope.of("allow", "network"):
        if rule.ports:
            port_rules.append(("accept", rule.value.version, rule.value, sorted(rule.ports)))
        else:
            static[rule.value.version].append(rule.value)

    reject = "reject with icmpx type admin-prohibited"
    lines = [
        f"add table inet {TABLE}",
        f"delete table inet {TABLE}",
        f"table inet {TABLE} {{",
    ]
    for fam, kind in ((4, "ipv4_addr"), (6, "ipv6_addr")):
        for name, nets in (("deny", deny[fam]), (f"static", static[fam])):
            body = f" elements = {{ {_elements(nets)} }}" if nets else ""
            lines.append(f"  set {name}{fam} {{ type {kind}; flags interval;{body} }}")
        lines.append(f"  set allow{fam} {{ type {kind}; flags timeout; }}")
        lines.append(f"  set allow{fam}p {{ type {kind} . inet_service; flags timeout; }}")
    lines += [
        "  chain output {",
        "    type filter hook output priority 0; policy drop;",
        f"    meta mark {FW_MARK} ip daddr {UPSTREAM[0]} accept",
        f"    ip daddr {UPSTREAM[0]} drop",
        '    oif "lo" accept',
    ]
    for fam, prefix in ((4, "ip"), (6, "ip6")):
        lines.append(f"    {prefix} daddr @deny{fam} {reject}")
    for action, fam, net, ports in port_rules:
        if action == "reject":
            prefix = "ip" if fam == 4 else "ip6"
            plist = ", ".join(str(p) for p in ports)
            lines.append(f"    {prefix} daddr {net} meta l4proto {{ tcp, udp }} th dport {{ {plist} }} {reject}")
    lines.append("    ct state established,related accept")
    for fam, prefix in ((4, "ip"), (6, "ip6")):
        lines.append(f"    {prefix} daddr @static{fam} accept")
        lines.append(f"    {prefix} daddr @allow{fam} accept")
        lines.append(f"    {prefix} daddr . tcp dport @allow{fam}p accept")
        lines.append(f"    {prefix} daddr . udp dport @allow{fam}p accept")
    for action, fam, net, ports in port_rules:
        if action == "accept":
            prefix = "ip" if fam == 4 else "ip6"
            plist = ", ".join(str(p) for p in ports)
            lines.append(f"    {prefix} daddr {net} meta l4proto {{ tcp, udp }} th dport {{ {plist} }} accept")
    lines += [f"    {reject}", "  }", "}"]
    return "\n".join(lines) + "\n"


def nft(script):
    subprocess.run(["nft", "-f", "-"], input=script, text=True, check=True, capture_output=True)


# --- the gateway ------------------------------------------------------------------------------
class Gateway:
    def __init__(self):
        self.lock = threading.Lock()
        self.scope = Scope([])
        self.learned = {}    # (ip, ports tuple) -> (name, time added)

    # scope / firewall
    def load(self):
        if MODE != "scoped":
            return Scope([])
        if not os.path.exists(SCOPE_FILE):
            log(f"warning: {SCOPE_FILE} not found: treating the scope as empty (nothing reachable)")
            return Scope([])
        return Scope.load(SCOPE_FILE)

    def apply(self, scope):
        if MODE == "scoped":
            nft(build_ruleset(scope))
        else:
            subprocess.run(["nft", "delete", "table", "inet", TABLE], capture_output=True)
        with self.lock:
            self.scope = scope
            kept = {}
            for (ip, ports), (name, _when) in self.learned.items():
                if scope.decide_name(name)[0]:
                    kept[(ip, ports)] = (name, 0.0)   # force a re-add into the fresh sets
            self.learned = kept
        for (ip, ports), (name, _when) in list(self.learned.items()):
            self.allow_address(ip, ports, name)
        allowed = len(scope.of("allow"))
        denied = len(scope.of("deny"))
        log(f"mode={MODE}: {allowed} allow and {denied} deny rule(s) active")

    def reload(self, *_):
        try:
            scope = self.load()
            self.apply(scope)
        except (ScopeError, subprocess.CalledProcessError, OSError) as exc:
            detail = getattr(exc, "stderr", "") or exc
            log(f"reload failed, keeping the previous rules: {detail}")

    def allow_address(self, ip, ports, name):
        if MODE != "scoped":
            return
        key = (ip, ports)
        now = time.time()
        with self.lock:
            previous = self.learned.get(key)
            if previous and now - previous[1] < REFRESH_AFTER:
                return
            self.learned[key] = (name, now)
        fam = 6 if ":" in ip else 4
        if ports:
            body = ", ".join(f"{ip} . {p} timeout {ELEMENT_TIMEOUT}" for p in ports)
            nft(f"add element inet {TABLE} allow{fam}p {{ {body} }}\n")
        else:
            nft(f"add element inet {TABLE} allow{fam} {{ {ip} timeout {ELEMENT_TIMEOUT} }}\n")
        log(f"allow {ip}{' ports ' + ','.join(map(str, ports)) if ports else ''} (answer for {name})")

    # DNS
    def upstream(self, packet):
        for _attempt in range(2):
            sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            try:
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_MARK, FW_MARK)
                sock.settimeout(4)
                sock.sendto(packet, UPSTREAM)
                response, _ = sock.recvfrom(4096)
            except OSError:
                continue
            finally:
                sock.close()
            if len(response) >= 4 and struct.unpack("!H", response[2:4])[0] & 0x0200:  # TC: retry over TCP
                try:
                    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as tcp:
                        tcp.setsockopt(socket.SOL_SOCKET, socket.SO_MARK, FW_MARK)
                        tcp.settimeout(5)
                        tcp.connect(UPSTREAM)
                        tcp.sendall(struct.pack("!H", len(packet)) + packet)
                        size = struct.unpack("!H", recv_exact(tcp, 2))[0]
                        return recv_exact(tcp, size)
                except OSError:
                    return response
            return response
        return None

    def answer(self, packet):
        """Bytes to send back for a DNS query packet (or None to drop it)."""
        try:
            parsed = parse_query(packet)
        except (IndexError, struct.error, ValueError):
            parsed = None
        if parsed is None:
            return error_response(packet, len(packet), 1) if len(packet) >= 12 else None  # FORMERR
        qname, _qtype, question_end = parsed
        rule = None
        if MODE == "scoped":
            with self.lock:
                scope = self.scope
            allowed, rule = scope.decide_name(qname)
            if not allowed:
                log(f"deny dns {qname}" + (f" (rule at line {rule.line})" if rule else " (not in scope)"))
                return error_response(packet, question_end, 3)  # NXDOMAIN
        response = self.upstream(packet)
        if response is None:
            return error_response(packet, question_end, 2)  # SERVFAIL
        if MODE == "scoped" and rule is not None:
            ports = tuple(sorted(rule.ports))
            for ip, _ttl in answer_addresses(response):
                try:
                    ipaddress.ip_address(ip)
                    self.allow_address(ip, ports, qname)
                except (ValueError, subprocess.CalledProcessError) as exc:
                    log(f"could not allow {ip} for {qname}: {getattr(exc, 'stderr', exc)}")
        return response


def recv_exact(sock, count):
    data = b""
    while len(data) < count:
        chunk = sock.recv(count - len(data))
        if not chunk:
            raise OSError("connection closed")
        data += chunk
    return data


def serve_udp(gateway, pool):
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.bind((LISTEN, LISTEN_PORT))

    def handle(packet, peer):
        try:
            reply = gateway.answer(packet)
            if reply is not None:
                sock.sendto(reply, peer)
        except Exception as exc:  # never let one bad packet stop the forwarder
            log(f"udp handler error: {exc!r}")

    while True:
        packet, peer = sock.recvfrom(4096)
        pool.submit(handle, packet, peer)


def serve_tcp(gateway, pool):
    server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind((LISTEN, LISTEN_PORT))
    server.listen(32)

    def handle(conn):
        try:
            with conn:
                conn.settimeout(5)
                size = struct.unpack("!H", recv_exact(conn, 2))[0]
                reply = gateway.answer(recv_exact(conn, size))
                if reply is not None:
                    conn.sendall(struct.pack("!H", len(reply)) + reply)
        except Exception as exc:
            log(f"tcp handler error: {exc!r}")

    while True:
        conn, _ = server.accept()
        pool.submit(handle, conn)


def main():
    if MODE not in ("open", "scoped"):
        sys.exit(f"SCOPE_MODE must be 'open' or 'scoped', got {MODE!r}")
    gateway = Gateway()
    try:
        scope = gateway.load()
        gateway.apply(scope)           # firewall first: fail closed if the rules cannot be loaded
    except (ScopeError, subprocess.CalledProcessError) as exc:
        sys.exit(f"cannot start: {getattr(exc, 'stderr', '') or exc}")

    pool = ThreadPoolExecutor(max_workers=16)
    threading.Thread(target=serve_udp, args=(gateway, pool), daemon=True).start()
    threading.Thread(target=serve_tcp, args=(gateway, pool), daemon=True).start()
    signal.signal(signal.SIGHUP, gateway.reload)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    time.sleep(0.5)                    # let the listeners bind before reporting ready
    open(READY_FILE, "w").close()
    log(f"ready (dns on {LISTEN}:{LISTEN_PORT}, upstream {UPSTREAM[0]})")
    while True:
        signal.pause()


if __name__ == "__main__":
    main()
