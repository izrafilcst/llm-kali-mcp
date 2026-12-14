"""Scope file parser and matcher, shared by the MCP server (kali_lab.py) and the egress gateway.

File format (one rule per line, '#' starts a comment):

    allow example.com                 # exactly this host (not its subdomains)
    allow *.example.com               # any subdomain, at any depth (not example.com itself)
    allow 203.0.113.7                 # one IP
    allow 198.51.100.0/24             # a network
    allow api.example.org ports=443,8443
    deny  admin.example.com           # exclusions always win over allow rules

Names are compared label by label (case-insensitive, trailing dot ignored, IDN converted to
ASCII); never by substring. A file with no `allow` rule allows nothing.
"""

import ipaddress
import re
from dataclasses import dataclass
from urllib.parse import urlsplit

LABEL = re.compile(r"^(?!-)[a-z0-9_-]{1,63}(?<!-)$")
SCHEME_PORTS = {"http": 80, "https": 443, "ftp": 21, "ssh": 22}


class ScopeError(ValueError):
    """The scope file has an invalid line."""


@dataclass(frozen=True)
class Rule:
    action: str          # "allow" | "deny"
    kind: str            # "host" | "wildcard" | "network"  (an IP is a /32 or /128 network)
    value: object        # normalized hostname / suffix, or an ip_network
    ports: frozenset     # empty = every port
    line: int
    text: str

    def allows(self, port):
        """An allow rule applies to this port (unknown port counts as covered)."""
        return not self.ports or port is None or port in self.ports

    def denies(self, port):
        """A deny rule applies to this port (a port-limited deny never blocks an unknown port)."""
        return not self.ports or (port is not None and port in self.ports)


def normalize_host(name):
    """Lowercase, strip the trailing dot, IDN to ASCII. Raises ScopeError if not a valid name."""
    name = name.strip().rstrip(".").lower()
    if not name:
        raise ScopeError("empty host name")
    try:
        name = name.encode("idna").decode("ascii")
    except UnicodeError as exc:
        raise ScopeError(f"invalid host name: {name!r}") from exc
    labels = name.split(".")
    if len(name) > 253 or not all(LABEL.match(label) for label in labels):
        raise ScopeError(f"invalid host name: {name!r}")
    return name


def parse_ports(spec):
    ports = set()
    for part in spec.split(","):
        part = part.strip()
        if not part:
            continue
        low, _, high = part.partition("-")
        try:
            first, last = int(low), int(high or low)
        except ValueError as exc:
            raise ScopeError(f"invalid port list: {spec!r}") from exc
        if not (1 <= first <= last <= 65535):
            raise ScopeError(f"port out of range: {part!r}")
        ports.update(range(first, last + 1))
    if not ports:
        raise ScopeError(f"empty port list: {spec!r}")
    return frozenset(ports)


def _parse_line(number, raw):
    text = raw.split("#", 1)[0].strip()
    if not text:
        return None
    words = text.split()
    if words[0].lower() not in ("allow", "deny"):
        raise ScopeError(f"line {number}: expected 'allow' or 'deny', got {words[0]!r}")
    if len(words) < 2:
        raise ScopeError(f"line {number}: missing target after {words[0]!r}")
    action, entry, options = words[0].lower(), words[1], words[2:]
    ports = frozenset()
    for option in options:
        key, _, value = option.partition("=")
        if key != "ports" or not value:
            raise ScopeError(f"line {number}: unknown option {option!r} (only ports=80,443 is supported)")
        ports = parse_ports(value)

    try:
        if "/" in entry:
            return Rule(action, "network", ipaddress.ip_network(entry, strict=False), ports, number, text)
        try:
            return Rule(action, "network", ipaddress.ip_network(entry), ports, number, text)
        except ValueError:
            pass
        if entry.startswith("*."):
            return Rule(action, "wildcard", normalize_host(entry[2:]), ports, number, text)
        if "*" in entry:
            raise ScopeError("'*' is only allowed as a leading '*.' label")
        return Rule(action, "host", normalize_host(entry), ports, number, text)
    except ScopeError as exc:
        raise ScopeError(f"line {number}: {exc}") from exc
    except ValueError as exc:
        raise ScopeError(f"line {number}: invalid network {entry!r}: {exc}") from exc


class Scope:
    def __init__(self, rules):
        self.rules = list(rules)

    # -- loading ---------------------------------------------------------------------------------
    @classmethod
    def parse(cls, text):
        rules = []
        for number, raw in enumerate(text.splitlines(), 1):
            rule = _parse_line(number, raw)
            if rule is not None:
                rules.append(rule)
        return cls(rules)

    @classmethod
    def load(cls, path):
        with open(path, encoding="utf-8") as handle:
            return cls.parse(handle.read())

    # -- views -----------------------------------------------------------------------------------
    def of(self, action, *kinds):
        return [r for r in self.rules if r.action == action and (not kinds or r.kind in kinds)]

    @property
    def empty(self):
        return not self.of("allow")

    # -- decisions -------------------------------------------------------------------------------
    @staticmethod
    def _name_matches(rule, name):
        if rule.kind == "host":
            return name == rule.value
        if rule.kind == "wildcard":
            return name.endswith("." + rule.value)
        return False

    def decide_name(self, name, port=None):
        """(allowed, rule_or_none) for a host name and optional port. Deny rules win."""
        try:
            name = normalize_host(name)
        except ScopeError:
            return False, None
        for rule in self.of("deny", "host", "wildcard"):
            if self._name_matches(rule, name) and rule.denies(port):
                return False, rule
        for rule in self.of("allow", "host", "wildcard"):
            if self._name_matches(rule, name) and rule.allows(port):
                return True, rule
        return False, None

    def decide_ip(self, address, port=None):
        """(allowed, rule_or_none) for one IP address and optional port."""
        ip = ipaddress.ip_address(address)
        for rule in self.of("deny", "network"):
            if ip.version == rule.value.version and ip in rule.value and rule.denies(port):
                return False, rule
        for rule in self.of("allow", "network"):
            if ip.version == rule.value.version and ip in rule.value and rule.allows(port):
                return True, rule
        return False, None

    def name_allowed(self, name, port=None):
        return self.decide_name(name, port)[0]

    def network_allowed(self, network):
        """True when the whole network sits inside one allow rule and touches no deny rule."""
        net = ipaddress.ip_network(network, strict=False)
        for rule in self.of("deny", "network"):
            if rule.value.version == net.version and net.overlaps(rule.value):
                return False
        return any(
            rule.value.version == net.version and net.subnet_of(rule.value) and not rule.ports
            for rule in self.of("allow", "network")
        )

    # -- targets given to tools ------------------------------------------------------------------
    @staticmethod
    def split_target(target):
        """Return (host_or_network, port) from 'host', 'host:port', 'http(s)://host[:port]/path'."""
        target = target.strip()
        if "://" in target:
            parts = urlsplit(target)
            host, port = parts.hostname, parts.port
            if host is None:
                raise ScopeError(f"no host in {target!r}")
            if port is None:
                port = SCHEME_PORTS.get(parts.scheme.lower())
            return host, port
        if "/" in target:  # CIDR such as 10.0.0.0/24
            return target, None
        if target.startswith("[") and "]" in target:  # [v6]:port
            host, _, rest = target[1:].partition("]")
            return host, int(rest[1:]) if rest.startswith(":") and rest[1:].isdigit() else None
        if target.count(":") == 1:
            host, _, port = target.partition(":")
            if not port.isdigit():
                raise ScopeError(f"invalid port in {target!r}")
            return host, int(port)
        return target, None

    def check_target(self, target, ports=None):
        """(allowed, reason). `ports` may be an iterable of ports to test as well."""
        try:
            host, port = self.split_target(target)
        except (ScopeError, ValueError) as exc:
            return False, f"cannot read target {target!r}: {exc}"
        if self.empty:
            return False, "the scope file has no 'allow' rule, so nothing is in scope"
        to_check = list(ports) if ports is not None else [port]
        try:
            if "/" in host:
                if not self.network_allowed(host):
                    return False, f"network {host} is not fully inside an allowed network"
                return True, "network is inside the scope"
            try:
                ipaddress.ip_address(host)
                is_ip = True
            except ValueError:
                is_ip = False
            for p in to_check:
                allowed, rule = self.decide_ip(host, p) if is_ip else self.decide_name(host, p)
                if not allowed:
                    where = f" port {p}" if p is not None else ""
                    why = f" (rule at line {rule.line}: {rule.text})" if rule is not None else ""
                    return False, f"{host}{where} is not in scope{why}"
        except ScopeError as exc:
            return False, str(exc)
        return True, "in scope"


def parse_port_list(spec):
    """Expand an nmap-style port list ('80,443,8000-8010') into a sorted list of ints."""
    return sorted(parse_ports(spec))
