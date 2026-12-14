# syntax=docker/dockerfile:1
# Egress gateway: owns the firewall and the DNS filter of the network namespace the Kali
# container joins. Small on purpose (alpine + nftables + python).
FROM alpine@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc
RUN apk add --no-cache nftables python3
COPY gateway/gateway.py gateway/lockdown.nft mcp/scope.py /opt/gateway/
# Drop-all first, then the real rules: no window in which the namespace is open.
CMD ["sh", "-c", "nft -f /opt/gateway/lockdown.nft && exec python3 /opt/gateway/gateway.py"]
