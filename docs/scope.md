# The scope file

`config/scope.conf` is the one file that says what the Kali container may reach when you run
`setup --isolated`. In the default (open) mode it is not read.

## Syntax

One rule per line; `#` starts a comment.

| Rule | Matches |
| --- | --- |
| `allow example.com` | exactly `example.com`, not its subdomains |
| `allow *.example.com` | any subdomain at any depth; **not** `example.com` itself |
| `allow 203.0.113.7` | one IP address (v4 or v6) |
| `allow 198.51.100.0/24` | a network |
| `allow api.example.org ports=443,8443` | only those ports (ranges: `8000-8100`) |
| `deny admin.example.com` | never reachable; exclusions always win over allow rules |

Names are compared label by label, case-insensitively, with the trailing dot ignored and IDN converted to
ASCII: never by substring. `*` is only valid as a leading `*.` label. A file with no `allow` rule allows
nothing. A line the parser does not understand is an error that names the line number.

## Commands

```bash
npx llm-kali-mcp scope show             # mode and active rules
npx llm-kali-mcp scope edit             # edit in $EDITOR, then validate
npx llm-kali-mcp scope validate
npx llm-kali-mcp scope check https://example.com
npx llm-kali-mcp scope check 198.51.100.9 443,8443
npx llm-kali-mcp scope reload           # tell the gateway to apply the file now
npx llm-kali-mcp scope logs             # decisions: "allow <ip> (answer for <name>)", "deny dns <name>"
```

(`scripts/scope.sh <command>` does the same from a clone.) `reload` validates the file first and, if it is
invalid, the gateway keeps the previous rules.

## How it is enforced

Two independent layers:

1. **MCP tools.** In scoped mode every tool that takes a target checks it against the file before it runs and
   returns `refused (out of scope): ...` otherwise. This is a convenience that gives the agent a clear message.
   It does not apply to what you type into `run_shell`.
2. **Gateway.** The Kali container shares the network namespace of a second container (`gateway`), which owns
   the firewall and the DNS resolver. Kali has no capabilities, so it cannot change either.
   - The firewall (nftables) drops everything leaving the namespace by default.
   - Static `allow` rules (IPs, networks) are loaded as is. `deny` rules are checked first.
   - The only resolver Kali can use is the gateway's forwarder. For an out-of-scope name it answers `NXDOMAIN`.
     For an in-scope name it forwards the query and adds the addresses in the answer to the allow list for one
     hour (with the rule's ports, if it had `ports=`).
   - The gateway's own upstream resolver is reachable only from the forwarder, so Kali cannot query another
     DNS server and cannot reach 127.0.0.11 directly.
   - The drop-all rule is installed before the gateway process starts, so there is no moment with an open
     network.

## Limits you must know

- **Addresses, not names, are what the firewall sees.** Anything on an address that an in-scope name resolves
  to is reachable. On a shared host or a CDN, that includes other sites. Measured: with `example.com` in scope,
  `curl --resolve example.org:443:<an address of example.com>` returned HTTP 200, because both names sit behind
  the same CDN addresses. The tools refuse `example.org`, and its name does not resolve, but a command that
  supplies the address itself gets through. If a target is behind a CDN, treat the scope as "this address, with
  any virtual host on it".
- **The DNS filter decides by name once, when a name is resolved.** An address learned for an in-scope name
  stays allowed for an hour even if the name's records later change.
- **Reverse DNS is blocked** (the names are not in your scope), so tools that print PTR names will show none.
- **Redirects.** A redirect to a name outside the scope fails at DNS; a redirect to an in-scope name works.
- **A wildcard allows every name under it that resolves**, including ones the program may exclude; list those
  with `deny`.
- **IPv6.** The same rules apply to IPv6 addresses; networks are matched per family.
- **UDP/ICMP.** Everything not allowed is dropped or rejected. ICMP to allowed addresses follows the allow rule.
- **It limits the container, not you.** Your MCP client and your browser are not affected.
- **No scope check is a substitute for reading the program's policy.** Rate limits, forbidden techniques and
  data-handling rules are not expressed in this file.
