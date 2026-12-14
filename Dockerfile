# syntax=docker/dockerfile:1
# Pinned base image (amd64). To update: docker buildx imagetools inspect kalilinux/kali-rolling
ARG KALI_DIGEST=sha256:007d88a0c53beea522372fcb259cf07e2134e1fbeb10ac5dcfdaf2b56a3ee8cd
FROM kalilinux/kali-rolling@${KALI_DIGEST}

# Kali metapackage: core | headless | default | large | everything
ARG KALI_PROFILE=headless
ENV DEBIAN_FRONTEND=noninteractive

# The tools behind the fixed MCP tools are installed explicitly, so they exist in every profile.
RUN case "$KALI_PROFILE" in core|headless|default|large|everything) ;; \
      *) echo "invalid KALI_PROFILE='$KALI_PROFILE' (core|headless|default|large|everything)" >&2; exit 1 ;; \
    esac \
 && apt-get update \
 && apt-get install -y "kali-linux-${KALI_PROFILE}" \
      ca-certificates curl jq libcap2-bin netcat-traditional python3 python3-venv \
      nmap nikto sqlmap whatweb ffuf dirb \
 && apt-get clean \
 && rm -rf /var/lib/apt/lists/*

RUN python3 -m venv /opt/mcp \
 && /opt/mcp/bin/pip install --no-cache-dir 'mcp==1.30.0'

# The container runs with cap_drop ALL: binaries that carry file capabilities (nmap, fping, ...)
# would fail at exec with EPERM. Without them, nmap -sT works.
RUN getcap -r /usr 2>/dev/null | cut -d' ' -f1 | xargs -r -n1 setcap -r

COPY mcp/kali_lab.py mcp/kali_status.py mcp/scope.py /opt/
