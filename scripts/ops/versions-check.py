#!/usr/bin/env python3
"""versions-check — is every runtime component on its Target (daily), and is each Target current (weekly)?

Targets live in the "Pinned versions" table of the dashboard's docs/DEPENDENCIES.md, one row per
component (ID, Target, Hold until, Note). This script reads what every server and running container
actually has (over SSH), what the stable gateway image contains (a local copy on the dev server), and
the newest upstream version of each component. What runs is read on every run (daily, from the 05:45
dependency audit), so a fix or a hold shows the next morning; the newest upstream versions are looked
up once a week (Mondays, or when a cached one is over 7 days old; see --latest-cache). It writes two
files that deps-audit-cron.sh passes on
to the 06:00 diagnostic: a report for the email and ISSUE|… lines for the AUTOSCAN block of
bug_list.md. The human decision happens there: update, roll or promote, or hold the row (Hold until
+ Note), which drops its findings to P3 until that date.

Read-only everywhere: `docker ps`, `docker exec <version command>` (gateways, sidecars and the document
worker's three containers), `apt-get -s` (a simulation), and
one `docker run --rm --network none` of the stable image on the dev server.

Two rows are about LinkedIn, Bob's company-page posts (dashboard plan social-bob-linkedin-page-api.md):
- `linkedin-api`: the LinkedIn-Version the code sends. Compared with the code on the dashboard's main
  (--dash-repo), and flagged as the version's retirement nears: LinkedIn retires a version about a
  year after its month.
- Each Agent's LinkedIn key (not a row: a key has no version): its end date, as the dashboard's daily
  LinkedIn key check (browser-check.py, 07:30 UTC) last read it from LinkedIn. Flagged under 14 days.

    versions-check.py --doc DEPENDENCIES.md --report R --issues I [--latest-cache C] [--hosts eu,us,dev,team1]
                      [--no-latest] [--dash-repo PATH]
"""

from __future__ import annotations

import argparse
import concurrent.futures
import dataclasses
import datetime
import json
import os
import re
import subprocess
import sys
import urllib.request

import private_servers

# ponytail: same map as agents_server_diagnostic.sh host_ip(); one more host means one more line in both.
# Private servers are added at run time (private_servers.py).
HOSTS = {"eu": "89.167.70.46", "us": "5.161.84.219", "dev": "204.168.223.245", "team1": "2.31.40.68"}
REGISTRY = "europe-west1-docker.pkg.dev/gold-verve-459312-e7/openclaw-gateway/gateway"
SSH_KEY = os.environ.get("SSH_KEY", os.path.expanduser("~/.ssh/hetzner-openclaw"))

# Components read from inside a gateway image (they move with the image tag, so they are compared
# with the stable image and with upstream, never agent by agent).
IMAGE_KEYS = ("openclaw", "node", "playwright", "chrome", "python")
# Every row this script knows how to check. A doc row outside this set is reported, and so is a
# missing one: a component must never drop out of the check silently.
# The Document processing worker on the dev server (dashboard services/document-worker, compose project
# docproc-worker): each read from its own running container.
WORKER_KEYS = ("docling-serve", "ocrmypdf", "caddy")
WORKER_HOST = "dev"
KNOWN = ("gateway-image", *IMAGE_KEYS, "hermes", "sidecar-chromium", "docker", "compose", "host-security", *WORKER_KEYS,
         "linkedin-api")

# LinkedIn (dashboard repo): where the code pins its API version, and how the key is judged.
LI_PINS = {"assets/skills/facebook-page/scripts/linkedin.py": r'^VERSION = "(\d{6})"',
           "scripts/ops/li-page-token.py": r'^LI_VERSION = "(\d{6})"'}
LI_API_WARN_DAYS = 90   # a LinkedIn API version is flagged this long before it retires
LI_KEY_WARN_DAYS = 14   # a LinkedIn key is flagged this long before it ends (the key check warns then too)

# Runs inside a gateway container (docker exec) or the stable image (docker run). No quotes survive
# to the caller: each value is `key=<command output>;`.
IMAGE_PROBE = r"""cd /app 2>/dev/null
printf 'node=%s;' "$(node --version 2>/dev/null)"
printf 'openclaw=%s;' "$(node -p 'require("/app/package.json").version' 2>/dev/null)"
printf 'playwright=%s;' "$(node -p 'require("playwright-core/package.json").version' 2>/dev/null)"
printf 'chrome=%s;' "$(for c in /opt/pw-browsers/chromium-*/chrome-linux64/chrome; do "$c" --version; done 2>/dev/null | head -1)"
printf 'python=%s' "$(python3 --version 2>&1 | head -1)"
"""

# Runs on each server as root. One line per fact; nothing is written anywhere.
HOST_PROBE = r"""set -u
echo "HOST|docker|$(docker version --format '{{.Server.Version}}' 2>/dev/null)"
echo "HOST|compose|$(docker compose version --short 2>/dev/null)"
echo "HOST|os|$(. /etc/os-release 2>/dev/null; echo "${PRETTY_NAME:-}")"
if up=$(apt-get -s -o Debug::NoLocking=1 dist-upgrade 2>/dev/null); then
  echo "HOST|security_updates|$(printf '%s\n' "$up" | grep -c '^Inst .*-security')"
else
  echo "HOST|security_updates|error"  # a broken apt must not read as "0 pending"
fi
echo "HOST|reboot_required|$([ -f /var/run/reboot-required ] && echo yes || echo no)"
IMG_PROBE=$(cat <<'PROBE'
""" + IMAGE_PROBE + r"""PROBE
)
seen=" "
docker ps --format '{{.Names}}|{{.Image}}|{{.Label "com.docker.compose.service"}}|{{.Label "agentglob.sidecar-of"}}|{{.Label "com.docker.compose.project"}}' | sort | while IFS='|' read -r n img svc side proj; do
  if [ "$svc" = openclaw-gateway ]; then
    echo "AGENT|openclaw|$n|$img|"
    case "$seen" in *" $img "*) ;; *) seen="$seen$img "; echo "IMAGE|$img|$(docker exec "$n" sh -c "$IMG_PROBE" 2>/dev/null | tr -d '\n|')";; esac
  elif [ "$svc" = hermes-gateway ]; then
    echo "AGENT|hermes|$n|$img|$(docker exec "$n" hermes --version 2>/dev/null | head -1 | tr -d '|')"
  elif [ -n "$side" ]; then
    echo "AGENT|sidecar|$n|$img|$(docker exec "$n" chromium --version 2>/dev/null | head -1 | tr -d '|')"
  elif [ "$proj" = docproc-worker ]; then
    case "$svc" in
      docling) echo "WORKER|docling-serve|$n|$(docker exec "$n" python -c "import importlib.metadata as m; print(m.version('docling-serve'))" 2>/dev/null | head -1 | tr -d '|')";;
      worker)  echo "WORKER|ocrmypdf|$n|$(docker exec "$n" ocrmypdf --version 2>/dev/null | head -1 | tr -d '|')";;
      proxy)   echo "WORKER|caddy|$n|$(docker exec "$n" caddy version 2>/dev/null | head -1 | cut -d' ' -f1 | tr -d '|')";;
    esac
  fi
done
# Each Agent with a LinkedIn key: when it ends, as the dashboard's 07:30 key check last read it from
# LinkedIn (0 = not read yet), when that check last ran, and when the key file was written (a key
# installed since then has not been checked). Never the key itself.
for t in /root/.openclaw/agents/*/li-page/token; do
  [ -f "$t" ] || continue
  a=$(basename "$(dirname "$(dirname "$t")")")
  echo "KEY|linkedin|$a|$(python3 -I -c 'import json, sys
try:
    k = json.load(open(sys.argv[1])).get("li_key") or {}
    print(int(k.get("ends") or 0), int(k.get("at") or 0), sep="|")
except Exception:
    print("0|0")' "/root/.openclaw/browser-check/$a/state.json" 2>/dev/null)|$(stat -c %Y "$t" 2>/dev/null)"
done
"""


# ── versions ──────────────────────────────────────────────────────────────────────────────────────

def nums(v: str | None) -> tuple[int, ...]:
    """'v2026.09.09.1' -> (2026, 9, 9, 1); a date in brackets wins: 'X v0.20.4 (2026.8.18)' -> (2026, 8, 18).
    Hermes is compared through semver(), not this."""
    if not v:
        return ()
    dated = re.search(r"\((\d{4}\.\d+\.\d+)\)", v)  # Hermes reports its release date in brackets
    m = re.search(r"\d+(?:\.\d+)*", dated.group(1) if dated else v)
    return tuple(int(x) for x in m.group(0).split(".")) if m else ()


def clean(v: str | None) -> str:
    """The version part of a command's output, for the report: 'Google Chrome for Testing 145.0' -> '145.0'."""
    if not v:
        return ""
    dated = re.search(r"\((\d{4}\.\d+\.\d+)\)", v)
    if dated:
        return dated.group(1)
    m = re.search(r"v?\d+(?:\.\d+)*", v.strip())
    return m.group(0) if m else v.strip()


def semver(v: str | None) -> str:
    """The X.Y.Z in a Hermes version: 'Hermes Agent v0.20.4 (2026.8.18)' -> '0.20.4', 'v1.0.0' -> '1.0.0'.
    '' for a date ('2026.8.18', 'v2026.9.24') and for anything else. Hermes moved from date tags to X.Y.Z in
    2026-10; as plain numbers every date is "newer" than every X.Y.Z, which read as "ok" for two months, so
    the two forms are never compared with each other."""
    for m in re.finditer(r"(?<![\d.])v?(\d+)\.(\d+)\.(\d+)(?![\d.])", v or ""):
        if int(m.group(1)) < 2000:
            return ".".join(m.groups())
    return ""


def cmp(a: str | None, b: str | None) -> int | None:
    """-1 / 0 / 1, or None when either side has no version."""
    x, y = nums(a), nums(b)
    if not x or not y:
        return None
    n = max(len(x), len(y))
    x, y = x + (0,) * (n - len(x)), y + (0,) * (n - len(y))
    return (x > y) - (x < y)


def gap(target: str, latest: str) -> str | None:
    """How far `latest` is ahead of `target`: 'major', 'minor', 'patch', or None when it is not."""
    if cmp(latest, target) != 1:
        return None
    t, l = nums(target), nums(latest)
    n = max(len(t), len(l), 3)
    t, l = t + (0,) * (n - len(t)), l + (0,) * (n - len(l))
    return "major" if l[0] > t[0] else "minor" if l[1] > t[1] else "patch"


def image_tag(ref: str) -> str:
    """'europe-west1-docker.pkg.dev/…/gateway:v2026.9.1.1' -> 'v2026.9.1.1'. '' for a digest (…@sha256:…)
    or no tag."""
    last = ref.rsplit("/", 1)[-1]
    if "@" in last:
        return ""
    return last.split(":", 1)[1] if ":" in last else ""


def version_tag(ref: str) -> str:
    """The image's tag when it is a version (v2026.9.1.1), else '' (latest, pr-123, a digest): those are
    listed in the report, never compared."""
    t = image_tag(ref)
    return t if re.fullmatch(r"v?\d+(\.\d+)+", t) else ""


# ── the pins table ────────────────────────────────────────────────────────────────────────────────

def real_date(s: str) -> bool:
    """'2026-12-01' yes; '2026-02-30', 'next week' no."""
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", s):
        return False
    try:
        datetime.date.fromisoformat(s)
    except ValueError:
        return False
    return True


@dataclasses.dataclass
class Pin:
    id: str
    target: str
    hold: str = ""
    note: str = ""


def parse_pins(doc: str) -> dict[str, Pin]:
    """The table under '## Pinned versions'. Columns are found by header name, so their order is free.
    Raises ValueError with the reason when the table is missing or a row cannot be read."""
    m = re.search(r"^## Pinned versions.*?$(.*?)(?=^## |\Z)", doc, re.M | re.S)
    if not m:
        raise ValueError('no "## Pinned versions" section')
    tables: list[list[str]] = [[]]  # the section may hold other tables (priorities); take the one with an ID column
    for l in m.group(1).splitlines():
        if l.strip().startswith("|"):
            tables[-1].append(l.strip())
        elif tables[-1]:
            tables.append([])
    lines = next((t for t in tables if t and re.search(r"\|\s*ID\s*\|", t[0], re.I)), [])
    if len(lines) < 3:
        raise ValueError("the Pinned versions section has no table with an ID column and rows")
    def cells(line: str) -> list[str]:  # split on | but not on an escaped \\|
        return [c.strip().replace("\\|", "|") for c in re.split(r"(?<!\\)\|", line.strip().strip("|"))]

    head = [c.lower() for c in cells(lines[0])]
    try:
        ci, ct, ch, cn = (head.index(k) for k in ("id", "target", "hold until", "note"))
    except ValueError:
        raise ValueError(f"the table needs the columns ID, Target, Hold until and Note (has: {', '.join(head)})")
    pins: dict[str, Pin] = {}
    for line in lines[2:]:
        row = cells(line)
        if len(row) != len(head):
            raise ValueError(f"row has {len(row)} cells, header has {len(head)}: {line[:80]}")
        pid, target, hold = (row[i].strip("`* ") for i in (ci, ct, ch))
        if not re.fullmatch(r"[a-z0-9-]+", pid) or not target:
            raise ValueError(f"row needs an ID (lowercase-hyphen) and a Target: {line[:80]}")
        if hold and not real_date(hold):
            raise ValueError(f"{pid}: Hold until must be a real date, YYYY-MM-DD, not {hold!r}")
        pins[pid] = Pin(pid, target, hold, row[cn])
    return pins


# ── reading the servers ───────────────────────────────────────────────────────────────────────────

@dataclasses.dataclass
class Survey:
    host: str
    facts: dict[str, str] = dataclasses.field(default_factory=dict)
    agents: list[tuple[str, str, str, str]] = dataclasses.field(default_factory=list)  # kind, name, image, version
    images: dict[str, dict[str, str]] = dataclasses.field(default_factory=dict)       # image ref -> component -> version
    workers: list[tuple[str, str, str]] = dataclasses.field(default_factory=list)     # component, container, version
    keys: list[tuple[str, int, int, int]] = dataclasses.field(default_factory=list)   # agent, ends, checked, written (epoch s)
    error: str = ""


def parse_kv(s: str) -> dict[str, str]:
    """'node=v24.20.0;openclaw=2026.2.19;…' -> {'node': 'v24.20.0', …}."""
    out = {}
    for part in s.split(";"):
        if "=" in part:
            k, v = part.split("=", 1)
            out[k.strip()] = v.strip()
    return out


def parse_probe(host: str, stdout: str) -> Survey:
    s = Survey(host)
    for line in stdout.splitlines():
        f = line.split("|")
        if f[0] == "HOST" and len(f) >= 3:
            s.facts[f[1]] = "|".join(f[2:]).strip()
        elif f[0] == "AGENT" and len(f) >= 5:
            s.agents.append((f[1], f[2], f[3], f[4].strip()))
        elif f[0] == "IMAGE" and len(f) >= 3:
            s.images[f[1]] = parse_kv(f[2])
        elif f[0] == "WORKER" and len(f) >= 4:
            s.workers.append((f[1], f[2], f[3].strip()))
        elif f[0] == "KEY" and len(f) >= 6 and f[1] == "linkedin":
            s.keys.append((f[2], *(int(x) if x.strip().isdigit() else 0 for x in f[3:6])))
    if not s.facts and not s.agents:
        s.error = "no answer"
    return s


def survey_host(host: str, timeout: int = 150) -> Survey:
    ip = HOSTS[host]
    try:
        r = subprocess.run(
            ["ssh", "-i", SSH_KEY, "-o", "ConnectTimeout=15", "-o", "BatchMode=yes",
             "-o", "StrictHostKeyChecking=accept-new", "-o", f"HostKeyAlias={host if host.startswith('ps-') else ip}", f"root@{ip}", "bash -s"],
            input=HOST_PROBE, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        return Survey(host, error=f"timed out after {timeout}s")
    s = parse_probe(host, r.stdout)
    if s.error:
        s.error = f"ssh exit {r.returncode}: {(r.stderr or '').strip()[:120] or 'no output'}"
    return s


def probe_stable_image(tag: str) -> tuple[str, dict[str, str]]:
    """The stable image's components, from a local copy on this (dev) server. ('', {}) when none."""
    try:
        refs = subprocess.run(["docker", "image", "ls", "--format", "{{.Repository}}:{{.Tag}}"],
                              capture_output=True, text=True, timeout=30).stdout.split()
    except (OSError, subprocess.TimeoutExpired):
        return "", {}
    local = sorted((r for r in refs if image_tag(r) == tag), key=lambda r: not r.startswith(REGISTRY))
    if not local:
        return "", {}
    try:
        out = subprocess.run(["docker", "run", "--rm", "--network", "none", "--entrypoint", "sh", local[0],
                              "-c", IMAGE_PROBE], capture_output=True, text=True, timeout=120).stdout
    except subprocess.TimeoutExpired:
        return local[0], {}
    return local[0], parse_kv(out.replace("\n", ""))


# ── upstream ──────────────────────────────────────────────────────────────────────────────────────

@dataclasses.dataclass
class Latest:
    version: str = ""
    security: bool = False  # a newer release is marked as a security release by its publisher
    note: str = ""
    error: str = ""
    at: str = ""        # the day it was looked up (the weekly cache)
    target: str = ""    # the Target it was judged against (node's security flag depends on it)


LATEST_EVERY_DAYS = 7  # a cached upstream answer is asked again after this many days (and every Monday)
LATEST_KEEP_DAYS = 8   # …and still used, while a new lookup fails, up to this age


def _get(url: str) -> str:
    req = urllib.request.Request(url, headers={"User-Agent": "agentglob-versions-check",
                                               "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=20) as r:
        return r.read().decode()


def latest_node(target: str) -> Latest:
    rel = json.loads(_get("https://nodejs.org/dist/index.json"))
    major = nums(target)[:1]
    line = [r for r in rel if nums(r["version"])[:1] == major]
    newest = max(line, key=lambda r: nums(r["version"]))["version"].lstrip("v")
    security = any(r.get("security") and cmp(r["version"], target) == 1 for r in line)
    lts = max((nums(r["version"])[0] for r in rel if r.get("lts")), default=0)
    note = f"Node {lts} is the newest LTS line." if major and lts > major[0] else ""
    return Latest(newest, security, note)


def latest_npm(pkg: str) -> Latest:
    return Latest(json.loads(_get(f"https://registry.npmjs.org/{pkg}/latest"))["version"])


def latest_github(repo: str) -> Latest:
    return Latest(json.loads(_get(f"https://api.github.com/repos/{repo}/releases/latest"))["tag_name"].lstrip("v"))


HERMES_SOAK_DAYS = 7  # owner rule (2026-12-08): a Hermes release is taken once it has been out this long
# "Names a security fix" = carries an advisory id. A heading is not enough: routine notes have one
# ("### Approvals and security" in v1.0.0, hardening only), and it would make every big release a P1.
SECURITY_NOTE = re.compile(r"CVE-\d{4}-\d+|GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}", re.I)


def pick_hermes_release(releases: list[dict], today: datetime.date, target: str) -> Latest:
    """The newest Hermes release that is not a pre-release and has been out HERMES_SOAK_DAYS. A newer one whose
    notes name a security fix is taken at once. `security` is set when any release after `target`, up to the
    one picked, names a security fix. Raises when nothing can be picked: an error is reported, never "ok"."""
    rel = []
    for r in releases:
        v, day = semver(r.get("tag_name")), (r.get("published_at") or "")[:10]
        if v and not r.get("prerelease") and not r.get("draft") and real_date(day):
            rel.append((nums(v), v, datetime.date.fromisoformat(day), bool(SECURITY_NOTE.search(r.get("body") or ""))))
    if not rel:
        raise RuntimeError("no release with an X.Y.Z tag listed (did the tag form change?)")
    rel.sort(reverse=True)
    pick = next((r for r in rel if r[3] or (today - r[2]).days >= HERMES_SOAK_DAYS), None)
    if pick is None:
        raise RuntimeError(f"no listed release is {HERMES_SOAK_DAYS} days old yet")
    have = nums(semver(target))
    security = any(r[3] for r in rel if have < r[0] <= pick[0])
    wait = f"{rel[0][1]} is out, under {HERMES_SOAK_DAYS} days old." if rel[0][0] > pick[0] else ""
    return Latest(pick[1], security, wait)


def latest_hermes(target: str) -> Latest:
    return pick_hermes_release(json.loads(_get("https://api.github.com/repos/NousResearch/hermes-agent/releases?per_page=50")),
                               datetime.date.today(), target)


def latest_chrome() -> Latest:
    return Latest(json.loads(_get(
        "https://versionhistory.googleapis.com/v1/chrome/platforms/linux/channels/stable/versions"))["versions"][0]["version"])


def latest_docker() -> Latest:
    found = re.findall(r"docker-(\d+\.\d+\.\d+)\.tgz", _get("https://download.docker.com/linux/static/stable/x86_64/"))
    return Latest(max(found, key=nums))


def latest_registry() -> Latest:
    out = subprocess.run(["gcloud", "artifacts", "docker", "tags", "list", REGISTRY, "--format=value(tag)",
                          "--limit=1000"], capture_output=True, text=True, timeout=90).stdout.split()
    tags = [t for t in out if re.fullmatch(r"v\d+(\.\d+)+", t)]
    if not tags:
        raise RuntimeError("no version tags listed")
    return Latest(max(tags, key=nums))


def fetch_latest(pins: dict[str, Pin], only: list[str] | None = None) -> dict[str, Latest]:
    """Newest upstream version per row that has one (python and host-security have none)."""
    jobs = {
        "gateway-image": latest_registry,
        "openclaw": lambda: latest_github("openclaw/openclaw"),
        "node": lambda: latest_node(pins["node"].target) if "node" in pins else Latest(error="no node row"),
        "playwright": lambda: latest_npm("playwright-core"),
        "chrome": latest_chrome,
        "hermes": lambda: latest_hermes(pins["hermes"].target if "hermes" in pins else ""),
        "sidecar-chromium": latest_chrome,
        "docker": latest_docker,
        "compose": lambda: latest_github("docker/compose"),
        "docling-serve": lambda: latest_github("docling-project/docling-serve"),
        "ocrmypdf": lambda: latest_github("ocrmypdf/OCRmyPDF"),
        "caddy": lambda: latest_github("caddyserver/caddy"),
    }
    if only is not None:
        jobs = {k: f for k, f in jobs.items() if k in only}
    if not jobs:
        return {}
    out: dict[str, Latest] = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(jobs)) as ex:
        futs = {k: ex.submit(f) for k, f in jobs.items()}
        for k, f in futs.items():
            try:
                out[k] = f.result(timeout=100)
            except Exception as e:  # one dead source must not hide the other rows
                out[k] = Latest(error=f"{type(e).__name__}: {str(e)[:100]}")
    return out


LATEST_SOURCES = ("gateway-image", "openclaw", "node", "playwright", "chrome", "hermes", "sidecar-chromium",
                  "docker", "compose", *WORKER_KEYS)


def resolve_latest(pins: dict[str, Pin], cache: dict, today: datetime.date,
                   fetch=fetch_latest) -> tuple[dict[str, Latest], dict]:
    """The weekly part: every source is asked again on a Monday (once that day), and on other days
    only a source whose cached answer is missing, over 7 days old, or judged against a Target that
    has since changed. A failed lookup keeps a cached answer up to 8 days old and is retried the next
    day. Returns (answers, new cache)."""
    def age(c: dict | None) -> int | None:
        try:
            return (today - datetime.date.fromisoformat(c["at"])).days if c else None
        except (KeyError, TypeError, ValueError):
            return None

    def due(k: str) -> bool:
        c, a = cache.get(k), age(cache.get(k))
        if a is None or a >= LATEST_EVERY_DAYS or (today.weekday() == 0 and a != 0):
            return True
        return k in pins and c.get("target", "") != pins[k].target

    fetched = fetch(pins, [k for k in LATEST_SOURCES if due(k)])
    out: dict[str, Latest] = {}
    new_cache = dict(cache)
    for k in LATEST_SOURCES:
        f, c = fetched.get(k), cache.get(k)
        if f is not None and not f.error:
            f.at, f.target = today.isoformat(), pins[k].target if k in pins else ""
            out[k] = f
            new_cache[k] = dataclasses.asdict(f)
        elif c and (age(c) or 0) <= LATEST_KEEP_DAYS:
            known = {f.name for f in dataclasses.fields(Latest)}
            out[k] = Latest(**{x: v for x, v in c.items() if x in known and x != "error"})  # not due, or the lookup failed
        else:
            out[k] = f if f is not None else Latest(error="not looked up")
    return out, new_cache


# ── findings ──────────────────────────────────────────────────────────────────────────────────────

@dataclasses.dataclass
class Issue:
    pri: str
    host: str
    agent: str
    title: str
    detail: str
    row: str = ""  # the pins row it belongs to, for holds

    def line(self) -> str:
        f = [self.pri, self.host, self.agent, self.title, self.detail]
        return "ISSUE|" + "|".join(re.sub(r"[|\r\n]+", " ", x).strip() for x in f)


HOLD_HOW = "hold it in docs/DEPENDENCIES.md (Hold until + Note)"
# What "update" means differs by where a component lives.
_IMAGE_HOW = "update the pin in the fork, build a gateway image, pilot it on one Agent, then promote it"
_HOST_HOW = ("upgrade it on each server in a quiet hour (a Docker upgrade restarts every Agent on that server), "
             "then raise the Target")
UPDATE_HOW = {
    "gateway-image": "pilot it on one Agent, then promote it (Platform, Releases)",
    **{k: _IMAGE_HOW for k in IMAGE_KEYS},
    "chrome": "update Playwright (Chrome comes with it), build a gateway image, pilot it on one Agent, then promote it",
    "hermes": ("follow the dashboard's docs/plans/active/hermes-upgrade-and-sync.md (build the image, test it on a "
               "throwaway, pilot one Hermes Agent, then the rest)"),
    "sidecar-chromium": "rebuild the sidecar image (it takes Debian's current Chromium), then re-run the Agent's provisioning",
    "docker": _HOST_HOW,
    "compose": _HOST_HOW,
    **{k: ("update the image digest in the dashboard's services/document-worker, rebuild and restart the worker on "
           "DevAgents when no job is running, re-run its integration tests, then raise the Target") for k in WORKER_KEYS},
}


def months_apart(target: str, latest: str) -> int | None:
    """For date versions (2026.2.19 -> 2026.9.7): whole months between them; None for other versions."""
    t, l = nums(target), nums(latest)
    if len(t) < 2 or len(l) < 2 or t[0] < 2000:
        return None
    return (l[0] - t[0]) * 12 + (l[1] - t[1])


def names(xs: list[str], limit: int = 8) -> str:
    short = [x.replace("-openclaw-gateway-1", "").replace("-hermes-gateway-1", "") for x in xs]
    return ", ".join(short[:limit]) + (f" and {len(short) - limit} more" if len(short) > limit else "")


def li_retires(version: str) -> datetime.date | None:
    """'202609' -> about 2027-09-15: LinkedIn retires a version about a year after its month (202510 ended
    2026-10-15). None when it is not a YYYYMM version."""
    if not re.fullmatch(r"\d{4}(0[1-9]|1[0-2])", version or ""):
        return None
    return datetime.date(int(version[:4]) + 1, int(version[4:]), 15)


LI_API_HOW = ("move `VERSION` in assets/skills/facebook-page/scripts/linkedin.py and `LI_VERSION` in "
              "scripts/ops/li-page-token.py (dashboard) to a newer month together, seal and approve one LinkedIn "
              "post to see it still works, then raise the Target")


def linkedin_api(target: str, code_pins: dict[str, str] | None, today: datetime.date) -> list[Issue]:
    out = []
    ends = li_retires(target)
    if ends is None:
        return [Issue("P3", "versions", "-", "linkedin-api Target is not a LinkedIn version",
                      f"The row says {target!r}; LinkedIn versions are a month, YYYYMM (202609).", "linkedin-api")]
    days = (ends - today).days
    if days <= 0:
        out.append(Issue("P1", "versions", "-", "LinkedIn API version retired",
                         f"{target} retired about {ends.isoformat()}, so Bob's LinkedIn posts fail. Decide: {LI_API_HOW}.",
                         "linkedin-api"))
    elif days <= LI_API_WARN_DAYS:
        out.append(Issue("P2", "versions", "-", "LinkedIn API version retires soon",
                         f"{target} retires about {ends.isoformat()} ({days} days). Decide: {LI_API_HOW}, or {HOLD_HOW}.",
                         "linkedin-api"))
    if code_pins is None:
        out.append(Issue("P3", "versions", "-", "linkedin-api not compared with the code",
                         "No dashboard checkout was given (--dash-repo), so the version the code sends was not read.",
                         "linkedin-api"))
        return out
    wrong = {f: v for f, v in code_pins.items() if v != target}
    if wrong:
        out.append(Issue("P3", "versions", "-", "DEPENDENCIES.md linkedin-api Target differs from the code",
                         f"The row says {target}; " + "; ".join(f"{f} has {v or 'no version'}" for f, v in sorted(wrong.items()))
                         + ". Correct the row, or the code (the two files must agree).", "linkedin-api"))
    return out


LI_KEY_HOW = ("make a new key (dashboard plan social-bob-linkedin-page-api.md §5 step 4; if LinkedIn's Token Generator "
              "fails, ask Claude for the direct sign-in way) and install it with scripts/ops/li-page-token.py")


def linkedin_key(host: str, agent: str, ends: int, checked: int, written: int, today: datetime.date) -> list[Issue]:
    if written and written > checked:   # installed since the last key check: the next one (07:30) reads it
        return []
    if not ends:
        return [Issue("P3", host, agent, "LinkedIn key end date not read",
                      f"{agent} has a LinkedIn key, but the daily LinkedIn key check (browser-check.py, 07:30 UTC) has no "
                      "end date for it from LinkedIn. Look at the 'LinkedIn key' line in its browser-status.md.", "")]
    end = datetime.datetime.fromtimestamp(ends, datetime.timezone.utc).date()
    days = (end - today).days
    if days <= 0:
        return [Issue("P1", host, agent, "LinkedIn key ran out",
                      f"{agent}'s LinkedIn key ended {end.isoformat()}, so Bob can't post on the LinkedIn page. "
                      f"Decide: {LI_KEY_HOW}.", "")]
    if days < LI_KEY_WARN_DAYS:
        return [Issue("P2", host, agent, "LinkedIn key ends soon",
                      f"{agent}'s LinkedIn key ends {end.isoformat()} ({days} days). Decide: {LI_KEY_HOW}.", "")]
    return []


def read_code_pins(repo: str) -> dict[str, str] | None:
    """The LinkedIn-Version each file pins on the dashboard's origin/main ('' when a file has none). None
    when no checkout was given or git can't read it."""
    if not repo:
        return None
    out = {}
    for path, pattern in LI_PINS.items():
        try:
            text = subprocess.run(["git", "-C", repo, "show", f"origin/main:{path}"], capture_output=True,
                                  text=True, timeout=30, check=True).stdout
        except (OSError, subprocess.SubprocessError):
            return None
        m = re.search(pattern, text, re.M)
        out[path] = m.group(1) if m else ""
    return out


# The Hermes version the dashboard's ChatGPT model list was copied from (dashboard repo).
HERMES_PICK = ("lib/agent-runtime/hermes-model-pick.ts", r'^export const HERMES_CODEX_KNOWN_VERSION = "([^"]*)"')


def read_hermes_pick(repo: str) -> str | None:
    """That version on the dashboard's origin/main ('' when the file has none). None when no checkout was given
    or git can't read it."""
    if not repo:
        return None
    try:
        text = subprocess.run(["git", "-C", repo, "show", f"origin/main:{HERMES_PICK[0]}"], capture_output=True,
                              text=True, timeout=30, check=True).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    m = re.search(HERMES_PICK[1], text, re.M)
    return m.group(1) if m else ""


def analyse(pins: dict[str, Pin], surveys: list[Survey], stable: tuple[str, dict[str, str]] | None,
            latest: dict[str, Latest] | None, today: datetime.date,
            code_pins: dict[str, str] | None = None, hermes_pick: str | None = None) -> tuple[list[Issue], list[str]]:
    issues: list[Issue] = []
    add = issues.append

    for pid in pins:
        if pid not in KNOWN:
            add(Issue("P3", "versions", "-", f"No check for the {pid} row",
                      f"docs/DEPENDENCIES.md has a Pinned versions row {pid!r} that versions-check.py does not know. "
                      "Add a detector and a latest-version source for it, or remove the row.", pid))
    for pid in KNOWN:
        if pid not in pins:
            add(Issue("P3", "versions", "-", f"No Pinned versions row for {pid}",
                      f"versions-check.py checks {pid} but docs/DEPENDENCIES.md has no row for it, so it has no Target. "
                      "Add the row.", pid))

    def target(pid: str) -> str:
        return pins[pid].target if pid in pins else ""

    hermes_target = semver(target("hermes"))
    if target("hermes") and not hermes_target:
        add(Issue("P3", "versions", "-", "hermes Target is not an X.Y.Z version",
                  f"The row says {target('hermes')!r}. Hermes releases are numbered X.Y.Z (0.23.6, 1.0.0); a date reads as "
                  "newer than all of them, so nothing about Hermes was compared. Set the Target to the version the "
                  "Hermes Agents run (`hermes --version`).", "hermes"))
    elif hermes_target and hermes_pick is not None and hermes_pick != hermes_target:
        add(Issue("P2", "versions", "-", "Hermes model list is for another Hermes version",
                  f"The Target is {hermes_target}; the dashboard's ChatGPT model list for Hermes Agents "
                  f"({HERMES_PICK[0]}) was copied from {hermes_pick or 'no version'}. Update the list for the Target "
                  "(or correct the Target), so the picker offers what that Hermes can run.", "hermes"))

    # 1. What runs, against the Target (agents, sidecars, servers).
    gw = target("gateway-image")
    for s in surveys:
        if s.error:
            add(Issue("P3", s.host, "-", "Versions not read", f"The version survey could not read {s.host}: {s.error}.", ""))
            continue
        behind: dict[str, list[str]] = {}
        for kind, name, image, ver in s.agents:
            if kind == "openclaw" and gw and version_tag(image) and cmp(version_tag(image), gw) == -1:
                behind.setdefault(version_tag(image), []).append(name)
        if behind:
            n = sum(len(v) for v in behind.values())
            groups = "; ".join(f"{t}: {names(v)} ({len(v)})" for t, v in sorted(behind.items(), key=lambda kv: nums(kv[0])))
            # Not deploy.sh: it rolls EVERY Agent on a server, pilots and stopped ones included.
            add(Issue("P2", s.host, f"{n} agents", "Agents on an older gateway image than the stable release",
                      f"Stable is {gw}. {groups}. Decide: upgrade them one at a time from the dashboard "
                      "(each Agent's Upgrade moves it to the latest stable, under its deploy lock), or "
                      f"{HOLD_HOW}.", "gateway-image"))
        # Hermes: X.Y.Z against X.Y.Z only (see semver). A Target that is not one is reported once, below.
        herm = [(name, semver(ver)) for k, name, _i, ver in s.agents if k == "hermes"]
        unread = [name for name, v in herm if not v]
        if unread:
            add(Issue("P3", s.host, f"{len(unread)} agents", "Hermes version not read",
                      f"`hermes --version` gave no X.Y.Z version on {names(unread)}, so they were not compared with the "
                      "Target. Check the container, or the version form this check reads.", "hermes"))
        old = [name for name, v in herm if v and hermes_target and cmp(v, hermes_target) == -1]
        if old:
            add(Issue("P2", s.host, f"{len(old)} agents", "Older Hermes than the Target",
                      f"Target {hermes_target}. Behind: {names(old)}. Decide: upgrade them from the dashboard, or {HOLD_HOW}.",
                      "hermes"))
        old = [name for k, name, _i, ver in s.agents
               if k == "sidecar" and target("sidecar-chromium") and cmp(ver, target("sidecar-chromium")) == -1]
        if old:
            add(Issue("P2", s.host, f"{len(old)} agents", "Older sidecar Chromium than the Target",
                      f"Target {target('sidecar-chromium')}. Behind: {names(old)}. Decide: rebuild and restart them, or "
                      f"{HOLD_HOW}.", "sidecar-chromium"))
        for comp, name, ver in s.workers:
            if target(comp) and cmp(ver, target(comp)) == -1:
                add(Issue("P2", s.host, "-", f"Document worker {comp} older than the Target",
                          f"{name} runs {clean(ver) or ver}, Target {target(comp)}. Decide: {UPDATE_HOW[comp]}, or {HOLD_HOW}.", comp))
        for pid, key in (("docker", "docker"), ("compose", "compose")):
            have = s.facts.get(key, "")
            if target(pid) and have and cmp(have, target(pid)) == -1:
                add(Issue("P2", s.host, "-", f"{pid.capitalize()} older than the Target",
                          f"{s.host} has {have}, Target {target(pid)}. Decide: upgrade the package on {s.host}, or {HOLD_HOW}.", pid))
        sec_s = s.facts.get("security_updates", "")
        if sec_s == "error":
            add(Issue("P3", s.host, "-", "Pending updates not read",
                      f"apt-get -s dist-upgrade failed on {s.host} (a broken apt state or unmet dependencies), so its "
                      f"security updates could not be counted. Check apt on {s.host}.", "host-security"))
        sec = int(sec_s) if sec_s.isdigit() else 0
        if sec:
            add(Issue("P2", s.host, "-", "Security updates pending",
                      f"{sec} security update(s) not installed on {s.host} (apt-get -s dist-upgrade). Decide: apt-get upgrade "
                      f"in a quiet hour, or {HOLD_HOW}.", "host-security"))
        if s.facts.get("reboot_required") == "yes":
            add(Issue("P3", s.host, "-", "Reboot pending",
                      f"{s.host} has installed updates that need a reboot (/var/run/reboot-required). Every Agent there "
                      "restarts with it. Decide when, or " + HOLD_HOW + ".", "host-security"))

    # 1b. A worker row whose container was not found on the dev server (read without error): the worker is
    # down or was removed. Only judged when the dev server was surveyed.
    dev = next((s for s in surveys if s.host == WORKER_HOST and not s.error), None)
    if dev is not None:
        seen = {comp for comp, _n, ver in dev.workers if clean(ver)}
        for comp in WORKER_KEYS:
            if comp in pins and comp not in seen:
                add(Issue("P3", WORKER_HOST, "-", f"Document worker {comp} not read",
                          f"No running {comp} container of the document worker (compose project docproc-worker) answered on "
                          f"{WORKER_HOST}. If Document processing is in use, the worker is down: check it on DevAgents.", comp))

    # 2. The stable image against the Targets of the image rows (keeps this doc true).
    if stable is not None and gw:
        ref, have = stable
        if not have:
            add(Issue("P3", "versions", "-", "Stable image contents not read",
                      f"No usable local copy of {gw} on the dev server, so the image rows could not be compared with it."
                      " Their Targets are compared with upstream only.", ""))
        for pid in IMAGE_KEYS:
            if have and target(pid) and not clean(have.get(pid)):
                add(Issue("P3", "versions", "-", f"The stable image has no {pid}",
                          f"{gw} reports no {pid}; the row says {target(pid)}. Whatever needs it on an Agent "
                          "(for chrome: the browser tool) fails there. Rebuild the image with it, or correct the row.", pid))
            elif have and target(pid) and cmp(have.get(pid), target(pid)) not in (0, None):
                add(Issue("P3", "versions", "-", f"DEPENDENCIES.md {pid} Target differs from the stable image",
                          f"The row says {target(pid)}; {gw} contains {clean(have.get(pid))}. Correct the row.", pid))

    # 3. Each Target against the newest upstream release.
    for pid, lat in (latest or {}).items():
        if pid not in pins:
            continue
        if lat.error:
            add(Issue("P3", "versions", "-", f"Latest {pid} not read", f"Could not read the newest {pid}: {lat.error}.", pid))
            continue
        if pid == "node" and lat.note:  # a newer LTS line is its own decision (a major upgrade)
            add(Issue("P3", "versions", "-", "Newer Node LTS line", f"{lat.note} Target {pins[pid].target}. "
                      f"Decide: plan the move (base image in the fork's Dockerfile), or {HOLD_HOW}.", pid))
        if pid == "hermes":
            if not hermes_target:
                continue  # reported above; a date Target is never compared
            if not semver(lat.version):
                add(Issue("P3", "versions", "-", "Latest hermes not read",
                          f"The newest Hermes release is tagged {lat.version!r}, not X.Y.Z, so it was not compared.", pid))
                continue
        g = gap(pins[pid].target, lat.version)
        if not g:
            continue
        pri = {"major": "P2", "minor": "P2", "patch": "P3"}[g]
        why = f"a {g} version behind"
        months = months_apart(pins[pid].target, lat.version)
        if months is not None:  # date versions: say how old, and 3 months is where it starts to matter
            pri = "P2" if months >= 3 else "P3"
            why = f"about {months} months newer" if months > 1 else "a newer release"
        if lat.security:
            pri, why = "P1", "a SECURITY release is available"
        if pid in ("chrome", "sidecar-chromium"):
            majors = nums(lat.version)[0] - nums(pins[pid].target)[0]
            if majors >= 2:
                pri, why = "P1", f"{majors} major versions behind Chrome stable (security fixes missing)"
        what = "Newer gateway image than the stable release" if pid == "gateway-image" else f"{pid} update available"
        how = UPDATE_HOW.get(pid, "update it, pilot it on one Agent, then roll")
        add(Issue(pri, "versions", "-", what,
                  f"Target {pins[pid].target}, newest {lat.version}: {why}. Decide: {how}, or {HOLD_HOW}.", pid))

    # 4. LinkedIn: the API version the code sends, and each Agent's key.
    if "linkedin-api" in pins:
        issues.extend(linkedin_api(pins["linkedin-api"].target, code_pins, today))
    for s in surveys:
        for agent, ends, checked, written in s.keys:
            issues.extend(linkedin_key(s.host, agent, ends, checked, written, today))

    # Holds: a held row's findings drop to P3 and carry the decision, until the date passes.
    for i in issues:
        p = pins.get(i.row)
        if p and p.hold and today <= datetime.date.fromisoformat(p.hold):
            i.pri, i.title = "P3", f"(held) {i.title}"
            i.detail += f" Held until {p.hold}: {p.note or 'no reason given'}."
    issues.sort(key=lambda i: (i.pri, i.host, i.title))
    return issues, report(pins, surveys, stable, latest or {}, issues, today)


def report(pins, surveys, stable, latest, issues, today) -> list[str]:
    out = [f"Version check — {today.isoformat()} (Targets from docs/DEPENDENCIES.md, Pinned versions)",
           "Servers and containers: read today. Newest versions: looked up weekly (Mondays); 'as of' is the lookup day.", ""]
    out.append(f"{'component':17} {'target':15} {'newest':15} {'as of':11} {'hold':11} status")
    for pid in KNOWN:
        if pid not in pins:
            continue
        lat = latest.get(pid)
        newest = "-" if lat is None else ("?" if lat.error else lat.version)
        asof = (lat.at or "-") if lat is not None and not lat.error else "-"
        mine = [i for i in issues if i.row == pid and i.host == "versions"]
        status = ", ".join(f"{i.pri} {i.title}" for i in mine) or "ok"
        out.append(f"{pid:17} {pins[pid].target:15} {newest:15} {asof:11} {pins[pid].hold or '-':11} {status}")
    out += ["", "Agents by gateway image (behind / at / ahead of the stable release):"]
    gw = pins.get("gateway-image").target if "gateway-image" in pins else ""
    for s in surveys:
        if s.error:
            out.append(f"  {s.host}: not read ({s.error})")
            continue
        count: dict[str, int] = {}
        for kind, _n, image, _v in s.agents:
            if kind == "openclaw":
                key = version_tag(image) or f"{image} (unversioned)"
                count[key] = count.get(key, 0) + 1
        mark = {-1: "behind", 0: "stable", 1: "ahead"}
        parts = [f"{t} ×{c}" + (f" ({mark.get(cmp(t, gw), '?')})" if "(unversioned)" not in t else "")
                 for t, c in sorted(count.items(), key=lambda kv: nums(kv[0]))]
        out.append(f"  {s.host}: " + ("; ".join(parts) or "no OpenClaw Agents"))
        for kind, n, _i, v in s.agents:
            if kind in ("hermes", "sidecar"):
                out.append(f"    {kind} {n}: {(semver(v) if kind == 'hermes' else clean(v)) or '?'}")
    out += ["", "Image contents (what running containers report, per image):"]
    seen = set()
    for s in surveys:
        for ref, comp in s.images.items():
            if ref in seen:
                continue
            seen.add(ref)
            out.append(f"  {image_tag(ref) or ref}: " + " · ".join(f"{k} {clean(comp.get(k)) or 'none'}" for k in IMAGE_KEYS))
    if stable:
        ref, have = stable
        out.append(f"  stable {gw} (local copy {ref or 'none'}): "
                   + (" · ".join(f"{k} {clean(have.get(k)) or 'none'}" for k in IMAGE_KEYS) if have else "not read"))
    out += ["", "Servers:"]
    for s in surveys:
        if not s.error:
            f = s.facts
            out.append(f"  {s.host}: docker {f.get('docker', '?')} · compose {f.get('compose', '?')} · {f.get('os', '?')}"
                       f" · {f.get('security_updates', '?')} security update(s) · reboot {'pending' if f.get('reboot_required') == 'yes' else 'no'}")
            if s.workers:
                out.append(f"    document worker: " + " · ".join(f"{c} {clean(v) or '?'}" for c, _n, v in s.workers))
    keys = [(s.host, *k) for s in surveys if not s.error for k in s.keys]
    if keys or "linkedin-api" in pins:
        out += ["", "LinkedIn:"]
        if "linkedin-api" in pins:
            r = li_retires(pins["linkedin-api"].target)
            out.append(f"  API version {pins['linkedin-api'].target}: retires about {r.isoformat() if r else '?'}")
        for host, agent, ends, checked, written in keys:
            if written and written > checked:
                say = "new LinkedIn key, checked at the next 07:30 UTC key check"
            elif ends:
                end = datetime.datetime.fromtimestamp(ends, datetime.timezone.utc).date()
                say = f"LinkedIn key ends {end.isoformat()} ({(end - today).days} days)"
            else:
                say = "LinkedIn key end date not read yet"
            out.append(f"  {host} {agent}: {say}")
    return out


# ── main ──────────────────────────────────────────────────────────────────────────────────────────

def write(path: str, text: str) -> None:
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--doc", required=True, help="docs/DEPENDENCIES.md, or - for stdin")
    ap.add_argument("--report", required=True)
    ap.add_argument("--issues", required=True)
    ap.add_argument("--hosts", default="", help="default: every server, Private ones included")
    ap.add_argument("--no-latest", action="store_true", help="skip the upstream lookups")
    ap.add_argument("--latest-cache", default="", help="JSON file keeping the weekly upstream answers")
    ap.add_argument("--today", default="", help="YYYY-MM-DD, for holds (default: today, UTC)")
    ap.add_argument("--dash-repo", default="", help="a dashboard checkout; its origin/main is read for the LinkedIn version")
    a = ap.parse_args(argv)
    today = datetime.date.fromisoformat(a.today) if a.today else datetime.datetime.now(datetime.timezone.utc).date()

    if a.doc == "-":
        doc = sys.stdin.read()
    else:
        with open(a.doc, encoding="utf-8") as f:
            doc = f.read()
    try:
        pins = parse_pins(doc)
    except ValueError as e:
        issue = Issue("P2", "versions", "-", "Pinned versions table unreadable",
                      f"docs/DEPENDENCIES.md: {e}. The weekly version check did not run.")
        write(a.issues, issue.line() + "\n")
        write(a.report, f"Version check — {today}: NOT RUN, {e}\n")
        return 0

    try:
        HOSTS.update(private_servers.private_servers())
    except Exception as e:  # the 06:00 scan reports it as an issue; here the other servers go on
        print(f"Private servers not listed: {type(e).__name__}", file=sys.stderr)
    hosts = [h for h in a.hosts.split(",") if h in HOSTS] if a.hosts else list(HOSTS)
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(hosts) + 2) as ex:
        surveys_f = [ex.submit(survey_host, h) for h in hosts]
        stable_f = ex.submit(probe_stable_image, pins["gateway-image"].target) if "gateway-image" in pins else None
        cache = {}
        if a.latest_cache and os.path.exists(a.latest_cache):
            try:
                with open(a.latest_cache, encoding="utf-8") as f:
                    cache = json.load(f)
            except (OSError, ValueError):
                cache = {}  # a broken cache means one extra week of lookups, nothing else
        latest_f = None if a.no_latest else ex.submit(resolve_latest, pins, cache, today)
        surveys = [f.result() for f in surveys_f]
        stable = stable_f.result() if stable_f else None
        latest, new_cache = latest_f.result() if latest_f else (None, None)
    if a.latest_cache and new_cache is not None:
        write(a.latest_cache + ".tmp", json.dumps(new_cache, indent=1, sort_keys=True))
        os.replace(a.latest_cache + ".tmp", a.latest_cache)
    issues, lines = analyse(pins, surveys, stable, latest, today, read_code_pins(a.dash_repo),
                            read_hermes_pick(a.dash_repo))
    write(a.issues, "".join(i.line() + "\n" for i in issues))
    write(a.report, "\n".join(lines) + "\n")
    print("\n".join(lines))
    return 0


if __name__ == "__main__":
    sys.exit(main())
