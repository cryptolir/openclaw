#!/usr/bin/env python3
"""Failed model calls per Agent, read from the logs (used by agents_server_diagnostic.sh).

An Agent whose provider refuses every call is still "running" with its port open, so the
other checks call it healthy. From 2026-12-12 to 2026-12-18 the shared OpenAI sign-in hit its
limit three times: three Agents logged 116 refused calls and the daily report said nothing.

  model_failures.py collect [since] [until]   on a host, as root: one MODELFAIL line per running
                                              Agent, provider and reason (default: the last 24 h)
  model_failures.py report                    MODELFAIL lines on stdin -> ISSUE lines on stdout

Read only. It prints counts, provider names and reasons: never message text, a token or an
account id.
"""
import collections
import datetime
import glob
import json
import os
import re
import subprocess
import sys

AGENTS = "/root/.openclaw/agents"
HERMES = "/root/.hermes/agents"
FEW = 3  # fewer failures than this, with a fallback set, is a blip

# First match wins. The words come from openclaw src/agents (formatAssistantErrorText,
# FailoverError messages) and from Hermes agent.conversation_loop.
REASONS = [
    ("no credit", r"billing error|run out of credits|requires more credits|insufficient.{0,12}(balance|credit|quota)|\b402\b"),
    ("rate limit", r"rate.?limit|usage.limit|too many requests|\b429\b"),
    ("sign-in or key refused", r"OAuth token refresh failed|unauthorized|authentication|invalid.{0,9}api.?key|No API key found|\b40[13]\b"),
    ("model not found", r"Unknown model|model.{0,60}(not found|does not exist|deprecated)|\b404\b"),
    ("timeout", r"timed? ?out|timeout|\b408\b"),
    ("provider down", r"overloaded|temporarily unavailable|\b5\d\d\b"),
]
# One refused call makes all of these fail until a person acts.
DEAD = {"no credit", "sign-in or key refused"}
COOLDOWN = "all in cooldown or unavailable"


def reason_of(text):
    for name, pattern in REASONS:
        if re.search(pattern, text, re.I):
            return name
    return "other error"


def openclaw_failures(lines, primary):
    """Counter of (provider, reason), and how many replies failed on every model.

    Each failed attempt logs twice, for its global lane and for its session lane: only the
    session one counts. The line names the provider only sometimes; otherwise it is the
    provider of the Agent's first-choice model.
    """
    found, last, all_failed = collections.Counter(), {}, 0
    for line in lines:
        if "Embedded agent failed before reply:" in line and "All models failed" in line:
            all_failed += 1
        m = re.search(r'lane task error: lane=session:\S+ durationMs=\d+ error="FailoverError: (.*)', line)
        if not m:
            continue
        named = re.search(r"(?:auth profile for|refresh failed for|Unknown model:) ([a-z0-9-]+)", m[1])
        provider = named[1] if named else primary
        # A sign-in in cooldown is waiting after the failure before it: same reason.
        reason = last.get(provider, "rate limit") if COOLDOWN in m[1] else reason_of(m[1])
        last[provider] = reason
        found[(provider, reason)] += 1
    return found, all_failed


def hermes_failures(lines, since, until):
    """The same from a Hermes errors.log, whose lines start with a UTC time."""
    found = collections.Counter()
    for line in lines:
        m = re.match(r"(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)", line)
        if not m or not since <= m[1] <= until or "API call failed (attempt" not in line:
            continue
        provider = re.search(r"\bprovider=([\w.-]+)", line)
        found[(provider[1] if provider else "unknown", reason_of(line.split("summary=", 1)[-1]))] += 1
    return found


def when(text):
    return datetime.datetime.strptime(text, "%Y-%m-%dT%H:%M:%SZ")


def emit(agent, found, fallbacks, all_failed):
    for (provider, reason), n in sorted(found.items()):
        print("MODELFAIL|%s|%s|%s|%s|%d|%d|%d" % (os.environ.get("HOST_NAME", "?"), agent, provider, reason, n, fallbacks, all_failed))


def collect(since="", until=""):
    now = datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None)
    start = when(since) if since else now - datetime.timedelta(hours=24)
    end = when(until) if until else now
    ps = subprocess.run(["docker", "ps", "--format", "{{.Names}}"], capture_output=True, text=True)
    running, bad = set(ps.stdout.split()), []
    for path in sorted(glob.glob(AGENTS + "/*/openclaw.json")):
        agent = path.split("/")[-2]
        name = agent + "-openclaw-gateway-1"
        if name not in running:
            continue
        try:
            with open(path) as f:
                model = json.load(f)["agents"]["defaults"]["model"]
            model = {"primary": model} if isinstance(model, str) else model
            log = subprocess.run(["docker", "logs", "--since", start.isoformat() + "Z", "--until", end.isoformat() + "Z", name],
                                 stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=60, check=True)
        except Exception:
            bad.append(agent)
            continue
        text = re.sub(r"\x1b\[\d+m", "", log.stdout.decode("utf-8", "replace"))
        found, all_failed = openclaw_failures(text.splitlines(), (model.get("primary") or "unknown").split("/")[0])
        emit(agent, found, len(model.get("fallbacks") or []), all_failed)
    for home in sorted(glob.glob(HERMES + "/*/home")):
        agent = home.split("/")[-2]
        if agent + "-hermes-gateway-1" not in running:
            continue
        lines, fallbacks = [], 0
        try:
            for log in glob.glob(home + "/logs/errors.log*"):
                with open(log, errors="replace") as f:
                    lines += f
            with open(home + "/config.yaml") as f:
                fallbacks = len(re.findall(r"^fallback_\w+:[ \t]*(?:\n[ -]|[^\s\[{\"'#])", f.read(), re.M))
        except OSError:
            bad.append(agent)
        emit(agent, hermes_failures(lines, str(start)[:19], str(end)[:19]), fallbacks, 0)
    if ps.returncode or bad:
        print("MODELFAIL_UNREAD|%s|%s" % (os.environ.get("HOST_NAME", "?"), ", ".join(bad) or "docker ps failed"))
    print("MODELFAIL_END|%s" % os.environ.get("HOST_NAME", "?"))


def report(lines):
    """One line per provider and reason; Agents that fail together share it."""
    groups = collections.defaultdict(list)
    for line in lines:
        c = line.rstrip("\n").split("|")
        if c[0] == "MODELFAIL_UNREAD":
            print(f"ISSUE|P2|{c[1]}|-|Model failures not checked for some Agents|Their log or config could not be read: {c[2]}.")
        if c[0] == "MODELFAIL" and len(c) == 8:
            groups[(c[3], c[4])].append((c[1], c[2], *map(int, c[5:])))
    for (provider, reason), rows in sorted(groups.items()):
        rows = [r for r in rows if reason in DEAD or r[2] >= FEW]
        if not rows:
            continue
        rows.sort(key=lambda r: -r[2])
        p1 = reason in DEAD or any(fallbacks == 0 or all_failed for _, _, _, fallbacks, all_failed in rows)
        who = "; ".join(f"{agent} {n}{', no fallback' if not fallbacks else ''}"
                        + (f", {all_failed} replies failed on every model" if all_failed else "")
                        for _, agent, n, fallbacks, all_failed in rows)
        host, agent = (rows[0][0], rows[0][1]) if len(rows) == 1 else ("fleet", provider)
        together = f"{len(rows)} Agents on this provider failed" if len(rows) > 1 else "Failed model calls"
        print(f"ISSUE|{'P1' if p1 else 'P2'}|{host}|{agent}|{provider}: {reason}|{together} in the last 24 h (calls): {who}. "
              "The log does not say if a fallback answered.")


if __name__ == "__main__":
    if sys.argv[1:2] == ["collect"]:
        collect(*sys.argv[2:4])
    elif sys.argv[1:] == ["report"]:
        report(sys.stdin)
    else:
        sys.exit(__doc__)
