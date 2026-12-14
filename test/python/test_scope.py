import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "mcp"))
from scope import Scope, ScopeError  # noqa: E402

SAMPLE = """
# comment
allow example.com
allow *.example.net
allow api.example.org ports=443,8443
allow 203.0.113.0/24
allow 198.51.100.7
deny  admin.example.net
deny  203.0.113.99
deny  api.example.org ports=8443
"""


class ParseTests(unittest.TestCase):
    def test_rules_and_comments(self):
        self.assertEqual(len(Scope.parse(SAMPLE).rules), 8)

    def test_bad_action_reports_line(self):
        with self.assertRaisesRegex(ScopeError, "line 2"):
            Scope.parse("allow example.com\npermit foo")

    def test_bad_port_and_host(self):
        for bad in ("allow example.com ports=0", "allow example.com ports=x", "allow exa_mple$.com",
                    "allow a*b.example.com", "allow", "allow example.com color=red"):
            with self.assertRaises(ScopeError, msg=bad):
                Scope.parse(bad)

    def test_empty_scope_allows_nothing(self):
        scope = Scope.parse("# nothing\n")
        self.assertTrue(scope.empty)
        self.assertFalse(scope.check_target("https://example.com")[0])


class NameTests(unittest.TestCase):
    def setUp(self):
        self.scope = Scope.parse(SAMPLE)

    def test_literal_is_exact(self):
        self.assertTrue(self.scope.name_allowed("example.com"))
        self.assertTrue(self.scope.name_allowed("EXAMPLE.com."))
        self.assertFalse(self.scope.name_allowed("www.example.com"))
        self.assertFalse(self.scope.name_allowed("example.com.invalid"))
        self.assertFalse(self.scope.name_allowed("notexample.com"))

    def test_wildcard_excludes_apex_and_matches_depth(self):
        self.assertTrue(self.scope.name_allowed("a.example.net"))
        self.assertTrue(self.scope.name_allowed("a.b.example.net"))
        self.assertFalse(self.scope.name_allowed("example.net"))
        self.assertFalse(self.scope.name_allowed("evilexample.net"))

    def test_deny_wins_over_wildcard(self):
        self.assertFalse(self.scope.name_allowed("admin.example.net"))

    def test_ports(self):
        self.assertTrue(self.scope.name_allowed("api.example.org", 443))
        self.assertFalse(self.scope.name_allowed("api.example.org", 80))
        self.assertFalse(self.scope.name_allowed("api.example.org", 8443))  # allowed list and deny list
        self.assertTrue(self.scope.name_allowed("api.example.org", None))   # DNS stage: port unknown

    def test_idn(self):
        scope = Scope.parse("allow bücher.example")
        self.assertTrue(scope.name_allowed("xn--bcher-kva.example"))


class IpTests(unittest.TestCase):
    def setUp(self):
        self.scope = Scope.parse(SAMPLE)

    def test_networks(self):
        self.assertTrue(self.scope.decide_ip("203.0.113.5")[0])
        self.assertFalse(self.scope.decide_ip("203.0.113.99")[0])
        self.assertTrue(self.scope.decide_ip("198.51.100.7")[0])
        self.assertFalse(self.scope.decide_ip("198.51.100.8")[0])
        self.assertFalse(self.scope.decide_ip("2001:db8::1")[0])

    def test_network_targets(self):
        self.assertFalse(self.scope.network_allowed("203.0.113.0/24"))  # overlaps the denied host
        self.assertFalse(self.scope.network_allowed("203.0.0.0/16"))
        self.assertTrue(Scope.parse("allow 10.0.0.0/16").network_allowed("10.0.4.0/24"))


class TargetTests(unittest.TestCase):
    def setUp(self):
        self.scope = Scope.parse(SAMPLE)

    def test_url_forms(self):
        ok = lambda t, **k: self.scope.check_target(t, **k)[0]
        self.assertTrue(ok("https://example.com/path?q=1"))
        self.assertTrue(ok("example.com"))
        self.assertTrue(ok("example.com:8080"))
        self.assertFalse(ok("https://www.example.com"))
        self.assertTrue(ok("https://api.example.org"))                 # 443 from the scheme
        self.assertFalse(ok("http://api.example.org"))                 # 80 is not listed
        self.assertTrue(ok("203.0.113.5"))
        self.assertFalse(ok("203.0.113.99"))

    def test_port_lists(self):
        self.assertTrue(self.scope.check_target("api.example.org", ports=[443])[0])
        self.assertFalse(self.scope.check_target("api.example.org", ports=[443, 22])[0])

    def test_reason_names_the_rule(self):
        allowed, reason = self.scope.check_target("https://admin.example.net")
        self.assertFalse(allowed)
        self.assertIn("line 8", reason)  # SAMPLE starts with a blank line

    def test_garbage(self):
        self.assertFalse(self.scope.check_target("http://")[0])
        self.assertFalse(self.scope.check_target("example.com:abc")[0])


if __name__ == "__main__":
    unittest.main()
