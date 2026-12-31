#!/usr/bin/env python3
"""Lists the Private servers we ordered at Hetzner, so the daily checks never miss one.

A Private server runs one customer's Agent Teams (openclaw-dashboard docs/plans/active/team-deploy-flow.md
section 4.7). The dashboard orders it in a Hetzner project that holds nothing else, so the project itself is the
list: a server the dashboard lost track of is checked too, and a removed one leaves the list by itself.

Prints one `<id> <ip>` a line. Read only.
  exit 0  the list is complete (no lines = no servers, or no token on this machine)
  exit 1  Hetzner could not be asked: the caller must say so, because no lines then means nothing
"""
import ipaddress
import json
import os
import re
import sys
import urllib.request

API = "https://api.hetzner.cloud/v1/servers"
LABEL = "agentglob-private-server"  # openclaw-dashboard lib/hetzner-order.ts SERVER_LABEL
TOKEN_FILE = "/root/.agentglob/team-servers/hcloud-token"
ID = re.compile(r"ps-[a-z0-9]{16}")


def servers_from(body: dict) -> dict[str, str]:
    """{id: ip} of the servers our dashboard made. The values end up in shell commands, so both are checked."""
    out = {}
    for s in body["servers"]:
        name = str(s.get("name") or "")
        if not ID.fullmatch(name) or (s.get("labels") or {}).get(LABEL) != name:
            continue
        ip = (((s.get("public_net") or {}).get("ipv4") or {}).get("ip")) or ""
        if ip:  # none yet while it is being made
            out[name] = str(ipaddress.IPv4Address(ip))
    return out


def private_servers() -> dict[str, str]:
    """Raises when Hetzner can't be asked."""
    path = os.environ.get("PRIVATE_SERVERS_TOKEN_FILE", TOKEN_FILE)
    if not os.path.exists(path):
        print(f"no {path}: Private servers are not listed", file=sys.stderr)
        return {}
    with open(path, encoding="utf-8") as f:
        token = f.read().strip()
    out, page = {}, 1
    while page:
        req = urllib.request.Request(f"{API}?per_page=50&page={page}", headers={"Authorization": f"Bearer {token}"})
        with urllib.request.urlopen(req, timeout=20) as r:
            body = json.load(r)
        out.update(servers_from(body))
        page = body["meta"]["pagination"]["next_page"]
    return out


if __name__ == "__main__":
    try:
        found = private_servers()
    except Exception as e:  # any reason: the caller only needs to know that the list is not complete
        sys.exit(f"Hetzner could not be asked for the Private servers: {type(e).__name__}")
    for name, ip in sorted(found.items()):
        print(name, ip)
