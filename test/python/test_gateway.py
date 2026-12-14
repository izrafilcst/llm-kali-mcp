import os
import struct
import sys
import unittest

HERE = os.path.dirname(__file__)
sys.path.insert(0, os.path.join(HERE, "..", "..", "mcp"))
sys.path.insert(0, os.path.join(HERE, "..", "..", "gateway"))
import gateway  # noqa: E402
from scope import Scope  # noqa: E402


def query(name, qtype=1, ident=0x1234):
    wire = b"".join(bytes([len(p)]) + p.encode() for p in name.split(".")) + b"\x00"
    return struct.pack("!HHHHHH", ident, 0x0100, 1, 0, 0, 0) + wire + struct.pack("!HH", qtype, 1)


def response(name, addresses, ident=0x1234):
    """A response with compressed answer names, like real resolvers send."""
    q = query(name, ident=ident)
    body = b""
    for kind, ip in addresses:
        if kind == "A":
            body += b"\xc0\x0c" + struct.pack("!HHIH", 1, 1, 60, 4) + bytes(int(x) for x in ip.split("."))
        elif kind == "AAAA":
            import socket
            body += b"\xc0\x0c" + struct.pack("!HHIH", 28, 1, 60, 16) + socket.inet_pton(socket.AF_INET6, ip)
        elif kind == "CNAME":
            body += b"\xc0\x0c" + struct.pack("!HHIH", 5, 1, 60, 2) + b"\xc0\x0c"
    header = struct.pack("!HHHHHH", ident, 0x8180, 1, len(addresses), 0, 0)
    return header + q[12:] + body


class DnsWireTests(unittest.TestCase):
    def test_parse_query(self):
        self.assertEqual(gateway.parse_query(query("www.Example.com"))[:2], ("www.Example.com", 1))

    def test_rejects_responses_and_multiple_questions(self):
        self.assertIsNone(gateway.parse_query(response("example.com", [("A", "1.2.3.4")])))
        multi = bytearray(query("example.com"))
        multi[4:6] = b"\x00\x02"
        self.assertIsNone(gateway.parse_query(bytes(multi)))

    def test_nxdomain_keeps_id_and_question(self):
        packet = query("example.org", ident=0xBEEF)
        reply = gateway.error_response(packet, gateway.parse_query(packet)[2], 3)
        ident, flags = struct.unpack("!HH", reply[:4])
        self.assertEqual(ident, 0xBEEF)
        self.assertEqual(flags & 0xF, 3)
        self.assertTrue(flags & 0x8000)
        self.assertEqual(reply[12:], packet[12:])

    def test_answer_addresses_follow_compression(self):
        found = gateway.answer_addresses(response("example.com", [("CNAME", ""), ("A", "93.184.216.34"), ("AAAA", "2606:2800::1")]))
        self.assertEqual([ip for ip, _ in found], ["93.184.216.34", "2606:2800::1"])

    def test_truncated_response_does_not_raise(self):
        self.assertEqual(gateway.answer_addresses(response("example.com", [("A", "1.2.3.4")])[:-3]), [])
        self.assertEqual(gateway.answer_addresses(b"\x00"), [])

    def test_compression_loop_is_rejected(self):
        loop = struct.pack("!HHHHHH", 1, 0x0100, 1, 0, 0, 0) + b"\xc0\x0c" + struct.pack("!HH", 1, 1)
        with self.assertRaises(ValueError):
            gateway.read_name(loop, 12)


class RulesetTests(unittest.TestCase):
    def build(self, text):
        return gateway.build_ruleset(Scope.parse(text))

    def test_default_drops_and_rejects(self):
        rules = self.build("")
        self.assertIn("policy drop", rules)
        self.assertIn("reject with icmpx type admin-prohibited", rules)
        self.assertIn("meta mark 1 ip daddr 127.0.0.11 accept", rules)
        self.assertLess(rules.index("ip daddr 127.0.0.11 drop"), rules.index('oif "lo" accept'))

    def test_deny_before_accept(self):
        rules = self.build("allow 10.0.0.0/8\ndeny 10.1.2.3\n")
        self.assertIn("elements = { 10.1.2.3/32 }", rules)
        self.assertLess(rules.index("@deny4"), rules.index("@static4 accept"))

    def test_port_limited_network(self):
        rules = self.build("allow 192.0.2.0/24 ports=80,443\n")
        self.assertIn("ip daddr 192.0.2.0/24 meta l4proto { tcp, udp } th dport { 80, 443 } accept", rules)

    def test_names_are_not_in_the_static_rules(self):
        self.assertNotIn("example.com", self.build("allow example.com\n"))


if __name__ == "__main__":
    unittest.main()
