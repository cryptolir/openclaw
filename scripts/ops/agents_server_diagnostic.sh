#!/usr/bin/env bash
#
# agents_server_diagnostic — AgentGlob fleet health, agent status & issue triage
# ─────────────────────────────────────────────────────────────────────────────
# Diagnostic protocol for the Hetzner agent hosts that run the openclaw
# gateways. It performs, in order:
#
#   A. Server health      — uptime, load, memory, swap, disk, docker hygiene
#   B. Agent status       — every *-openclaw-gateway-1 container: running?
#                           port listening? crash-looping? recent errors?
#   C. List all issues    — collected from A + B with a severity each
#   D. Prioritise         — issues sorted P0 (critical) → P3 (cosmetic)
#   E. Write bug_list.md  — the prioritised issues are written into the
#                           <!-- AUTOSCAN --> block of bug_list.md
#
# Known failure signatures it recognises (learned from real incidents):
#   - gateway not listening / container not running .............. P0
#     (not if On hold: a user stopped it from the dashboard ..... HOLD)
#   - container "Restarting" (crash loop) ....................... P0
#   - disk free < DISK_FREE_CRIT_GB (next image pull fails) ..... P0
#   - OOM kill in kernel log .................................... P1
#   - low memory headroom / no swap / heavy swap use ............ P1
#   - uncaught EPIPE / plugin (mcp-bridge) crash ................ P1
#   - model not responding (typing-TTL / no-reply / timeout) .... P1
#   - auth/token failure (401, setMyCommands) ................... P1
#   - failed model calls in the last 24 h (model_failures.py): no
#     fallback, no credit, or a refused sign-in or key ......... P1
#     otherwise, from 3 calls on ............................... P2
#   - provider model-discovery timeout (e.g. venice) ............ P2
#   - disk free < DISK_FREE_WARN_GB (one image pull left) ....... P2
#   - no docker log rotation (unbounded logs) ................... P2
#   - docker.env key not reaching the container ................. P2
#   - container holds a value its own docker.env does not ....... P1
#   - container mounts a host path that no longer exists ........ P1
#   - container mounts a path inside a git worktree ............. P2
#   - SECRETS CONTAINMENT: container can read a non-empty secrets
#     file, or a .bak/.tmp snapshot, through any mount ........... P1
#   - compose file missing the secrets shadow line ............... P1
#   - agent session dir large (>SESSION_DIR_WARN_MB MiB) ......... P2
#   - agent workspace dir large (>WORKSPACE_DIR_WARN_MB MiB) ..... P1
#   - mcp-bridge "No servers configured" noise .................. P3
#
# Usage:
#   ./agents_server_diagnostic.sh [options] [host ...]
#     host            one or more of: eu  us  dev  team1  ps-<id>  all  (default: all)
#
#   --bug-list PATH   path to bug_list.md   (default: $DASH_REPO/docs/ops/bug_list.md)
#   --no-write        print the report only; do not touch bug_list.md
#   --since DURATION  gateway-log lookback for the scan (default: 30m)
#   -h | --help       this help
#
# Requires: ssh access to the hosts via $SSH_KEY (default ~/.ssh/hetzner-openclaw)
# Portable to bash 3.2 (macOS) — the orchestrator avoids assoc arrays / mapfile.
#
set -uo pipefail

# ── Fleet definition (functions, not assoc arrays → bash 3.2 / macOS safe) ────
SSH_KEY="${SSH_KEY:-$HOME/.ssh/hetzner-openclaw}"
host_ip()    { case "$1" in eu) echo "89.167.70.46";; us) echo "5.161.84.219";; dev) echo "204.168.223.245";; team1) echo "2.31.40.68";; ps-*) awk -v h="$1" '$1==h{print $2}' <<< "$PRIVATE";; *) echo "";; esac; }
host_label() { case "$1" in eu) echo "1stClaw/EU";; us) echo "2ndClaw/US";; dev) echo "DevAgents/Dev";; team1) echo "team-1/Team";; ps-*) echo "Private server $1";; *) echo "$1";; esac; }
# dev = DevAgents, a platform-only deploy target since dashboard #480 (2026-09-02).
# The probe runs on DevAgents itself for that host — over ssh like the others,
# so one code path serves all three. Same SSH_KEY; it is authorized there.
# team1 = the first Deploy a Team server (Hetzner CPX32, Germany), added 2026-10-15.
ALL_HOSTS="eu us dev team1"
# ps-… = Private servers, one customer's own (private_servers.py). They come and go, so they are asked for, not listed here.
PRIVATE_OK=1
PRIVATE="$(python3 "$(dirname "${BASH_SOURCE[0]}")/private_servers.py" 2>/dev/null)" || PRIVATE_OK=0
ALL_HOSTS="$ALL_HOSTS$(awk 'NF{printf " %s", $1}' <<< "$PRIVATE")"
# A Private server's host key is kept under its id: Hetzner gives a removed server's address to the next one.
host_key_name() { case "$1" in ps-*) echo "$1";; *) host_ip "$1";; esac; }

# ── Thresholds (tune here) ───────────────────────────────────────────────────
# Disk is judged in GB FREE, not % used: what breaks is the next gateway image
# pull (~8.7 G), and on a 75 G disk "90% used" is 7.5 G free — already too small
# for one, so the old P0 only fired once a roll could no longer succeed.
# Keep DISK_FREE_CRIT_GB equal to MIN_FREE_GB in prune-gateway-images.sh.
DISK_FREE_WARN_GB=20  # GB free → P2 below this (room for one more pull, not two)
DISK_FREE_CRIT_GB=10  # GB free → P0 below this (the next image pull fails)
MEM_AVAIL_WARN=500    # MiB available → P1 below this
SWAP_USED_WARN=1024   # MiB swap in use → P1 above this (thrashing)
LOG_SINCE="30m"       # gateway-log lookback window
SESSION_DIR_WARN_MB=100   # MiB per-agent sessions/ dir  → P2
WORKSPACE_DIR_WARN_MB=500 # MiB per-agent workspace/ dir → P1
# Keys that legitimately sit in docker.env WITHOUT being forwarded, so the
# env-forwarding check above stays quiet about them:
#   OPENCLAW_IMAGE / CONFIG_DIR / WORKSPACE_DIR / *_PORT - consumed by compose
#     itself for interpolation; they were never meant to reach the container.
#     OPENCLAW_GATEWAY_BIND is the same, one step further removed: compose
#     interpolates it into the gateway COMMAND ("${OPENCLAW_GATEWAY_BIND:-lan}"),
#     so the value arrives as an argv entry, never as an env var. Verified
#     2026-08-09 by the check itself flagging it on all 13 US agents.
#   NVIDIA_API_KEY - provider retired in the OpenRouter migration.
#   WALLET_PRIVATE_KEY, RAIN_API_KEY - written by the dashboard Core Package UI
#     but read by nothing (verified 2026-08-09: zero refs across openclaw src/
#     and skills/). If either gains a consumer, remove it here and add it to the
#     compose allowlist instead - do not silence a key that is actually used.
#   OPENCLAW_HOME_VOLUME / EXTRA_MOUNTS / DOCKER_APT_PACKAGES - deploy-level
#     knobs consumed while BUILDING the compose invocation, like the paths above.
#   HYPERLIQUID_PRIVATE_KEY, GOG_KEYRING_PASSWORD, GOG_KEYRING_BACKEND - carried
#     by the EU host older provisioning template; zero readers in openclaw src/
#     or skills/ (verified 2026-08-09), i.e. dead entries rather than a
#     forwarding bug.
#   OPENCLAW_CONFIG_LOCKED, OPENCLAW_WORKSPACE_LOCKED - marks for the config-lock
#     check below. Host-only on purpose: nothing in the container reads them.
#
# Deliberately NOT silenced, because they DO have readers and so a missing
# forward is a real fault: GEMINI_API_KEY (16 refs). RPC_URL was listed here too
# until its only reader — the ostium skill — was removed; the variable is gone
# from the global env and from every agent, so there is nothing left to flag.
# run of this check found GEMINI_API_KEY on an EU agent with no compose entry -
# a fifth instance of the OB-21 class, which is the whole point of the check.
ENV_FORWARD_IGNORE="OPENCLAW_IMAGE OPENCLAW_CONFIG_DIR OPENCLAW_WORKSPACE_DIR OPENCLAW_GATEWAY_PORT OPENCLAW_BRIDGE_PORT OPENCLAW_GATEWAY_BIND OPENCLAW_HOME_VOLUME OPENCLAW_EXTRA_MOUNTS OPENCLAW_DOCKER_APT_PACKAGES NVIDIA_API_KEY WALLET_PRIVATE_KEY RAIN_API_KEY HYPERLIQUID_PRIVATE_KEY GOG_KEYRING_PASSWORD GOG_KEYRING_BACKEND OPENCLAW_CONFIG_LOCKED OPENCLAW_WORKSPACE_LOCKED"

# ── Args ─────────────────────────────────────────────────────────────────────
SELECT="" ; WRITE=1
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# bug_list.md moved to the private dashboard repo (2026-07-10). Default assumes
# the dev-server layout (both checkouts side by side); override with --bug-list.
DASH_REPO="${DASH_REPO:-/root/AgentGlob_Apps/openclaw-dashboard}"
BUG_LIST="${DASH_REPO}/docs/ops/bug_list.md"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --bug-list) BUG_LIST="$2"; shift 2 ;;
    --no-write) WRITE=0; shift ;;
    --since)    LOG_SINCE="$2"; shift 2 ;;
    -h|--help)  sed -n '2,49p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    eu|us|dev|team1|ps-*)  SELECT="$SELECT $1"; shift ;;
    all)        SELECT="$ALL_HOSTS"; shift ;;
    *) echo "ERROR: unknown arg '$1' (try --help)" >&2; exit 2 ;;
  esac
done
[[ -z "${SELECT// }" ]] && SELECT="$ALL_HOSTS"

# ── Remote probe ─────────────────────────────────────────────────────────────
# Runs on each host as root. Emits machine-readable lines on stdout:
#   METRIC|<host>|<name>|<value>|<ok|warn|crit|hold>
#   ISSUE|<P0|P1|P2|P3>|<host>|<agent|->|<title>|<detail>
remote_probe() {
  local name="$1" ip="$2"
  ssh -i "$SSH_KEY" -o ConnectTimeout=15 -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o HostKeyAlias="$(host_key_name "$name")" \
      "root@${ip}" \
      "HOST_NAME='${name}' LOG_SINCE='${LOG_SINCE}' DISK_FREE_WARN_GB='${DISK_FREE_WARN_GB}' DISK_FREE_CRIT_GB='${DISK_FREE_CRIT_GB}' MEM_AVAIL_WARN='${MEM_AVAIL_WARN}' SWAP_USED_WARN='${SWAP_USED_WARN}' SESSION_DIR_WARN_MB='${SESSION_DIR_WARN_MB}' WORKSPACE_DIR_WARN_MB='${WORKSPACE_DIR_WARN_MB}' ENV_FORWARD_IGNORE='${ENV_FORWARD_IGNORE}' bash -s" 2>/dev/null <<'REMOTE'
set -uo pipefail
H="${HOST_NAME:-?}"
em(){ printf '%s\n' "$*"; }
rd(){ awk -v k="$1" '$1==k{print int($2/1024)}' /proc/meminfo; }   # MiB

# ── A. SERVER HEALTH ─────────────────────────────────────────────────────────
load1=$(awk '{print $1}' /proc/loadavg); cores=$(nproc)
em "METRIC|$H|load_1m|${load1} (of ${cores} vCPU)|$(awk -v l="$load1" -v c="$cores" 'BEGIN{print (l>c)?"warn":"ok"}')"

memtotal=$(rd MemTotal:); memavail=$(rd MemAvailable:)
mst=ok; [ "${memavail:-0}" -lt "$MEM_AVAIL_WARN" ] && mst=warn
em "METRIC|$H|mem_avail|${memavail}MiB / ${memtotal}MiB|$mst"
[ "$mst" = warn ] && em "ISSUE|P1|$H|-|Low memory headroom|Only ${memavail}MiB available (warn<${MEM_AVAIL_WARN}MiB); OOM risk under load."

swaptotal=$(rd SwapTotal:); swapfree=$(rd SwapFree:); swapused=$(( ${swaptotal:-0} - ${swapfree:-0} ))
if [ "${swaptotal:-0}" -eq 0 ]; then
  em "METRIC|$H|swap|NONE|warn"
  em "ISSUE|P1|$H|-|No swap configured|0 swap: an OOM hard-kills a gateway instead of degrading. Add a swapfile."
else
  sst=ok; [ "$swapused" -gt "$SWAP_USED_WARN" ] && sst=warn
  em "METRIC|$H|swap_used|${swapused}MiB / ${swaptotal}MiB|$sst"
  [ "$sst" = warn ] && em "ISSUE|P1|$H|-|Heavy swap usage|${swapused}MiB swap in use; host is memory-pressured. Consider a RAM rescale."
fi

diskpct=$(df -P / | awk 'END{gsub("%","",$5); print $5}')
diskfree=$(df -P / | awk 'END{print int($4/1048576)}')   # whole GB free (df -P: 1K blocks)
dst=ok; [ "$diskfree" -lt "$DISK_FREE_WARN_GB" ] && dst=warn; [ "$diskfree" -lt "$DISK_FREE_CRIT_GB" ] && dst=crit
em "METRIC|$H|disk_root|${diskpct}% (${diskfree}G free)|$dst"
[ "$diskfree" -lt "$DISK_FREE_CRIT_GB" ] && em "ISSUE|P0|$H|-|Disk almost full|${diskfree}G free (${diskpct}% used) — the next gateway image pull needs ~${DISK_FREE_CRIT_GB}G, so the next roll will fail on disk."
[ "$diskfree" -lt "$DISK_FREE_WARN_GB" ] && [ "$diskfree" -ge "$DISK_FREE_CRIT_GB" ] && em "ISSUE|P2|$H|-|Disk filling|${diskfree}G free (${diskpct}% used) — room for one more gateway image pull, not two (warn<${DISK_FREE_WARN_GB}G)."

if [ ! -f /etc/docker/daemon.json ] || ! grep -q max-size /etc/docker/daemon.json 2>/dev/null; then
  em "ISSUE|P2|$H|-|No docker log rotation|/etc/docker/daemon.json lacks max-size; container logs grow unbounded (disk-fill risk on a crash loop)."
fi

# No `cmd | grep -q` here: under pipefail the writer's SIGPIPE turns a match into a miss
# (OB-57). Every check below feeds grep -q a here-string instead.
if grep -qiE 'Out of memory: Killed process' <<< "$(dmesg -T 2>/dev/null)"; then
  em "ISSUE|P1|$H|-|OOM kill in kernel log|$(dmesg -T 2>/dev/null | grep -iE 'Out of memory: Killed process' | tail -1 | cut -c1-160)"
fi

# ── B. AGENT / CONTAINER STATUS ──────────────────────────────────────────────
for cname in $(docker ps -a --format '{{.Names}}' | grep -- '-openclaw-gateway-1' 2>/dev/null); do
  agent="${cname%-openclaw-gateway-1}"
  status=$(docker inspect -f '{{.State.Status}}' "$cname" 2>/dev/null || echo missing)
  restarts=$(docker inspect -f '{{.RestartCount}}' "$cname" 2>/dev/null || echo 0)
  envf="/root/.openclaw/agents/${agent}/docker.env"
  gwport=$(grep -E '^OPENCLAW_GATEWAY_PORT=' "$envf" 2>/dev/null | cut -d= -f2)

  # On hold: a user stopped it from the dashboard (Agent page Stop, Board power
  # OFF) and openclaw-dashboard lib/agent-control.ts left this marker. It counts
  # only if newer than the container's last start, so a stale marker never
  # hides a later crash. The path is duplicated there; change both together.
  hold=""; _hf="/root/.openclaw/on-hold/${cname}"
  _sa=$(docker inspect -f '{{.State.StartedAt}}' "$cname" 2>/dev/null)
  if [ "$status" != running ] && [ -n "$_sa" ] && [ -n "$(find "$_hf" -newermt "$_sa" 2>/dev/null)" ]; then
    hold=" (on hold since $(date -r "$_hf" +%F))"
  fi

  cst=ok; [ "$status" != running ] && cst=crit; [ -n "$hold" ] && cst=hold
  em "METRIC|$H|agent:${agent}|${status}${hold} restarts=${restarts} port=${gwport:-?}|$cst"

  # Restart-count delta vs the previous scan, keyed on container ID so a
  # recreate (new ID, counter reset to 0) starts a fresh baseline instead of
  # producing false alarms.
  cid=$(docker inspect -f '{{.Id}}' "$cname" 2>/dev/null | cut -c1-12)
  if [ -n "$cid" ]; then
    prevr=$(grep "^${cid} " /var/tmp/agentglob-restart-baseline.txt 2>/dev/null | awk '{print $2}' | head -1)
    if [ -n "$prevr" ] && [ "$restarts" -ge $((prevr + 3)) ]; then
      em "ISSUE|P1|$H|$agent|Restart count climbing|RestartCount ${prevr}→${restarts} since the last scan (same container) — instability even if the error signature is unknown."
    fi
    echo "$cid $restarts $cname" >> /var/tmp/agentglob-restart-baseline.next
  fi

  if [ "$status" != running ]; then
    [ -z "$hold" ] && em "ISSUE|P0|$H|$agent|Agent not running|Container status='${status}' (expected running)."
    continue
  fi
  case "$(docker ps --filter "name=^${cname}$" --format '{{.Status}}')" in
    Restarting*) em "ISSUE|P0|$H|$agent|Crash loop|Container is restarting repeatedly." ;;
  esac
  # gateway actually serving? (catches internal boot-loops: container 'Up' but
  # the gateway never reaches 'listening', e.g. the mcp-bridge EPIPE loop)
  if [ -n "$gwport" ] && ! grep -q ":${gwport} " <<< "$(ss -ltn 2>/dev/null)"; then
    em "ISSUE|P0|$H|$agent|Gateway port not listening|Port ${gwport} not bound; gateway not serving (possible boot loop)."
  fi

  logs=$(docker logs "$cname" --since "$LOG_SINCE" 2>&1)
  grep -qiE 'Uncaught exception|EPIPE' <<< "$logs" \
    && em "ISSUE|P1|$H|$agent|Gateway uncaught exception|EPIPE/Uncaught in last ${LOG_SINCE} — likely a plugin/MCP server crash (see mcp-bridge)."
  # `aborted due to timeout` was REMOVED from this pattern 2026-08-10. It matched
  # the venice model-DISCOVERY timeout, which the P2 rule below already reports
  # correctly — so one boot-time line raised two issues, and this one told the
  # reader to go look at a hanging or invalid primary model, which is not what
  # happened. Discovery runs at startup, so EVERY fleet recreate produced a wave
  # of these: a 15-agent EU roll produced 13 (measured; on researcher the sole
  # match was one line 32s after container start, with zero user-facing failures
  # after it). Same shape as the 401 rule above — two different failures sharing
  # one rule, the remedy wrong for one of them. This rule now keeps only the
  # signals that mean a real request went unanswered.
  grep -qiE 'typing TTL reached|no reply' <<< "$logs" \
    && em "ISSUE|P1|$H|$agent|Model not responding|typing-TTL / no-reply in logs — a request went unanswered; primary model may be hanging or invalid."
  # Two DIFFERENT failures used to share this rule, and the shared remedy was
  # wrong for one of them. Measured on us/projectmanager (2026-08-09): the only
  # matches were two `[ws] unauthorized … reason=token_mismatch` lines, and the
  # row told the reader to go rotate a bot token or an API key — neither of
  # which is involved. `Unauthorized` here is the GATEWAY's own auth handshake,
  # not a provider 401. Genuine revoked-credential cases are already caught,
  # correctly, by the `terminal channel error` rule below.
  grep -qiE 'setMyCommands.*401|: 401' <<< "$logs" \
    && em "ISSUE|P1|$H|$agent|Provider auth failure (401)|A 401 from an upstream API in the last ${LOG_SINCE} — bot token or API key likely invalid."
  grep -q 'reason=token_mismatch' <<< "$logs" \
    && em "ISSUE|P1|$H|$agent|Gateway token mismatch|The dashboard and this container disagree on the gateway token, so calls are refused before reaching the model — chat fails with a generic error. NOT a bot token or API key. Restart the container (it re-reads its config on boot); if it recurs, redeploy."
  grep -qiE 'Discovery attempt failed: TimeoutError' <<< "$logs" \
    && em "ISSUE|P2|$H|$agent|Model-provider discovery timeout|A provider (e.g. venice) discovery is timing out; fallback may be impaired."
  grep -qiE 'No servers configured' <<< "$logs" \
    && em "ISSUE|P3|$H|$agent|mcp-bridge no servers|mcp-bridge loaded with no servers (log noise; harmless)."
  grep -q 'terminal channel error' <<< "$logs" \
    && em "ISSUE|P1|$H|$agent|Channel paused on terminal error|Gateway circuit paused a channel (invalid credential — e.g. revoked bot token). Fix the credential; it re-probes hourly."

  # Tight-loop detector: log bytes written in the last hour (file size is
  # capped by rotation, so measure via docker logs --since).
  lograte=$(docker logs --since 1h "$cname" 2>&1 | wc -c)
  if [ "${lograte:-0}" -gt $((5 * 1024 * 1024)) ]; then
    em "ISSUE|P2|$H|$agent|High log write rate|$((lograte / 1024 / 1024))MB of log output in the last hour — likely a tight error loop."
  fi

  # ── env forwarding: a docker.env key that never reaches the container ─────
  # docker-compose.yml has NO `env_file`, so a per-agent key is delivered only
  # if it is ALSO named in both compose `environment:` blocks. Forget that and
  # the feature ships silently broken: the dashboard saves the key and reports
  # success while the agent behaves as if it were never set. This class has
  # bitten four times (AGENTGLOB_RUNTIME_*, GMAIL_*/GCAL_*, HERE_NOW, and the
  # grid skill) and every time a human found it days later — see OB-22 / OB-21.
  #
  # Deliberately checked by SYMPTOM rather than against a list of key names:
  # "present on disk, absent in the container" needs no knowledge of which keys
  # exist, so a key invented next month is covered without editing this script.
  # It also catches host compose drift, which a name-list check would miss.
  if [ -f "$envf" ]; then
    _cenv=$(docker exec "$cname" env 2>/dev/null | cut -d= -f1 | sort -u)   # one exec per agent, not per key
    if [ -n "$_cenv" ]; then
      _missing=""
      for _k in $(grep -oE "^[A-Za-z_][A-Za-z0-9_]*=" "$envf" 2>/dev/null | tr -d "=" | sort -u); do
        case " $ENV_FORWARD_IGNORE " in *" $_k "*) continue ;; esac
        grep -qx "$_k" <<< "$_cenv" || _missing="${_missing}${_k} "
      done
      if [ -n "$_missing" ]; then
        em "ISSUE|P2|$H|$agent|Key in docker.env never reaches the container|Saved for this agent but missing from its container env: ${_missing}- so any skill needing it fails as though unconfigured, while the dashboard shows it set. Cause is nearly always the compose allowlist: add the key to BOTH service blocks in /opt/openclaw/docker-compose.yml (with a :- default so agents without it are unaffected), then recreate the agent with: cd /opt/openclaw && env -i PATH=\"\$PATH\" HOME=\"\$HOME\" docker compose -p ${agent} --env-file ${envf} up -d --force-recreate openclaw-gateway (a plain up -d is a no-op when the config hash matches; env -i because Compose prefers the calling shell exported variables over --env-file). If the key IS already in the repo compose, then THIS HOST has drifted - reconcile /opt/openclaw to main."
      fi
    fi
  fi

  # ── per-agent disk: sessions + workspace (outside docker log rotation) ────
  agdir="/root/.openclaw/agents/${agent}"
  for _chk in "sessions:${SESSION_DIR_WARN_MB}:P2" "workspace:${WORKSPACE_DIR_WARN_MB}:P1"; do
    _sub="${_chk%%:*}"; _rest="${_chk#*:}"; _thresh="${_rest%%:*}"; _pri="${_rest#*:}"
    _path="${agdir}/${_sub}"
    [ -d "$_path" ] || continue
    _mb=$(du -sm "$_path" 2>/dev/null | awk '{print int($1+0)}')
    [ -n "$_mb" ] || continue
    [ "$_mb" -gt 0 ]  || continue
    _st=ok; [ "$_mb" -ge "$_thresh" ] && _st=warn
    em "METRIC|$H|agent:${agent}:${_sub}_mb|${_mb}MB|${_st}"
    [ "$_st" = warn ] && em "ISSUE|${_pri}|$H|${agent}|Large ${_sub} dir|${_sub}/ is ${_mb}MB (warn>=${_thresh}MB); grows unbounded — consider archiving old data."
  done
done

# Rotate the restart baseline written above (next scan compares against it).
if [ -f /var/tmp/agentglob-restart-baseline.next ]; then
  mv /var/tmp/agentglob-restart-baseline.next /var/tmp/agentglob-restart-baseline.txt
fi

# Fold the hourly gateway-watchdog's findings (last 24h) into this scan —
# the watchdog never writes bug_list.md itself (single-writer rule).
if [ -f /root/.openclaw/watchdog-state.json ]; then
  python3 - <<'PYWD'
import json, datetime
try:
    entries = json.load(open("/root/.openclaw/watchdog-state.json"))
except Exception:
    entries = []
cutoff = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(hours=24)
import os
H = os.environ.get("HOST_NAME", "?")
for e in entries:
    try:
        ts = datetime.datetime.fromisoformat(e["ts"].replace("Z", "+00:00"))
    except Exception:
        continue
    if ts < cutoff:
        continue
    agent = e.get("container", "?").replace("-openclaw-gateway-1", "")
    action, reason = e.get("action"), e.get("reason", "?")
    if action in ("skipped", "start-failed"):
        print(f"ISSUE|P1|{H}|{agent}|Watchdog: container down, not revived|action={action} reason={reason} at {e['ts']} — needs human action.")
    elif action == "revived":
        print(f"ISSUE|P3|{H}|{agent}|Watchdog revived container|exit={e.get('exitCode')} at {e['ts']} — crashed and was auto-restarted; check why it exited.")
PYWD
fi

# ── D2. SECRETS CONTAINMENT (dashboard#359 Rev 28, Invariants 17/18) ─────────
# The shadow mount is a CONFIG invariant a future deploy could silently drop;
# this check makes that loud. Artifact-level by design: we test what each
# container can actually read, never what the compose file intends.
for cname in $(docker ps --format '{{.Names}}' | grep -- '-openclaw-gateway-1' 2>/dev/null); do
  agent="${cname%-openclaw-gateway-1}"
  # Invariant 17: the secrets path must exist, be ZERO bytes, and be unwritable.
  cread=$(docker exec "$cname" sh -c '
    if [ ! -e /home/node/.openclaw/docker.env ]; then echo NOFILE
    elif [ -s /home/node/.openclaw/docker.env ]; then echo READABLE-NONEMPTY
    elif touch /home/node/.openclaw/docker.env 2>/dev/null; then echo WRITABLE
    else echo SHADOWED; fi' 2>/dev/null || echo EXEC-FAILED)
  case "$cread" in
    SHADOWED) ;;  # healthy
    READABLE-NONEMPTY)
      em "ISSUE|P1|$H|$agent|Container can READ its secrets file|The shadow mount is missing or broken: /home/node/.openclaw/docker.env is non-empty inside the container, so every key in it (wallet keys included) is readable by the agent. Fix: confirm /opt/openclaw/docker-compose.yml carries the empty.env shadow line for BOTH services, /opt/openclaw/empty.env exists and is empty, then recreate: cd /opt/openclaw && env -i PATH=\"\$PATH\" HOME=\"\$HOME\" docker compose -p ${agent} --env-file /root/.openclaw/agents/${agent}/docker.env up -d --force-recreate openclaw-gateway - the --force-recreate is REQUIRED: a plain up -d matches the stored config hash, prints Running and changes nothing (verified on 1stClaw 2026-08-22). Re-probe this agent afterwards rather than assuming; confirm the file reads 0 bytes inside the container." ;;
    WRITABLE)
      em "ISSUE|P1|$H|$agent|Secrets shadow is WRITABLE from the container|The shadow must be read-only (:ro). A writable shadow lets the agent alter what the host believes about its own env. Same fix path as the shadow line; verify the :ro suffix." ;;
    NOFILE)
      em "ISSUE|P2|$H|$agent|No secrets file visible in container|Neither the real file nor the shadow is present at /home/node/.openclaw/docker.env — the shadow line may point at a missing /opt/openclaw/empty.env (docker then creates a DIRECTORY, or the mount failed). Verify empty.env exists on the host." ;;
    *)
      em "ISSUE|P2|$H|$agent|Secrets containment probe failed|docker exec could not determine the container view ($cread). Rerun by hand: docker exec $cname ls -la /home/node/.openclaw/docker.env" ;;
  esac
  # Invariant 18: no plaintext snapshot reachable through the same mount.
  snaps=$(docker exec "$cname" sh -c 'ls /home/node/.openclaw/docker.env.bak* /home/node/.openclaw/docker.env.tmp* 2>/dev/null | head -3' 2>/dev/null)
  if [ -n "$snaps" ]; then
    em "ISSUE|P1|$H|$agent|Secrets SNAPSHOT reachable from container|Plaintext .bak/.tmp snapshots of the secrets file are visible inside the container: ${snaps}. These predate the backups-out-of-mount change (dashboard PR #373) or were written by an old dashboard build. Move them: mkdir -p /root/.openclaw/backups && mv /root/.openclaw/agents/${agent}/docker.env.bak* /root/.openclaw/agents/${agent}/docker.env.tmp* /root/.openclaw/backups/ 2>/dev/null" ;
  fi
done
# >>> config-lock (dashboard plan docs/plans/active/config-lock.md, K18)
# The mark is the root-only docker.env line OPENCLAW_CONFIG_LOCKED=1, plus OPENCLAW_WORKSPACE_LOCKED=1 (or =keep-memory, for an
# Agent that owns its MEMORY.md) when its instruction files are locked too, and OPENCLAW_CONFIG_LOCK=1
# (which also reaches the gateway) when its plugins and allowed commands are locked. The probe runs as the Agent's
# own user and only looks: it must never try a write, which would change a file on a broken lock.
# The folder itself is writable on purpose; what protects a file is root as its owner, no write for
# others, and a root-owned sticky folder around it.
CONFIG_LOCK_PROBE='
  R="${CONFIG_LOCK_ROOT:-/home/node/.openclaw}"
  want() { # path, owner, mode...
    p="$1"; o="$2"; shift 2
    [ -L "$p" ] && { echo "$p is a symlink"; return; }
    s=$(stat -c "%u %a" "$p" 2>/dev/null) || { echo "$p is missing"; return; }
    for m in "$@"; do [ "$s" = "$o $m" ] && return; done
    echo "$p is owner:mode $(echo "$s" | tr " " ":")"
  }
  want "$R" 0 1775
  want "$R/openclaw.json" 0 640
  want "$R/.env" 0 640
  want "$R/hooks" 0 755
  if [ "$2" = 1 ]; then # stage 2: the allowed commands and the plugins are root'"'"'s too
    want "$R/exec-approvals.json" 0 640
    want "$R/extensions" 0 755
    find "$R/extensions" ! -type l \( ! -uid 0 -o -perm /022 \) 2>/dev/null | head -3 | sed "s/$/ is not only root'"'"'s/"
  fi
  if [ -n "$1" ] && [ "$1" != 0 ]; then
    W="$R/workspace"
    want "$W" 0 1775
    want "$W/skills" 0 755
    for f in AGENTS SOUL TOOLS IDENTITY USER HEARTBEAT BOOTSTRAP MEMORY; do
      [ "$f" = MEMORY ] && [ "$1" = keep-memory ] && continue
      want "$W/$f.md" 0 644
    done
    want "$W/memory.md" 0 644
  fi
  echo PROBED'
for cname in $(docker ps --format '{{.Names}}' | grep -- '-openclaw-gateway-1' 2>/dev/null); do
  agent="${cname%-openclaw-gateway-1}"
  lenv="${CONFIG_LOCK_AGENTS:-/root/.openclaw/agents}/${agent}/docker.env"
  grep -qx 'OPENCLAW_CONFIG_LOCKED=1' "$lenv" 2>/dev/null || continue
  lws=$(sed -n 's/^OPENCLAW_WORKSPACE_LOCKED=//p' "$lenv" | tail -1)
  lst2=$(sed -n 's/^OPENCLAW_CONFIG_LOCK=//p' "$lenv" | tail -1)
  lout=$(docker exec -u 1000 "$cname" sh -c "$CONFIG_LOCK_PROBE" probe "$lws" "$lst2" 2>/dev/null)
  case "$lout" in
    PROBED) ;;  # healthy
    *PROBED)
      lbad=$(sed '/^PROBED$/d' <<< "$lout" | tr '\n' ';' | tr '|' ' ')
      em "ISSUE|P1|$H|$agent|Config lock is broken|This Agent is marked as locked, but it can change or replace a locked file: ${lbad} Something wrote there without keeping the owner. Check who changed the config before you lock it again: the lock keeps what is there. Then lock it from the dashboard." ;;
    *)
      em "ISSUE|P2|$H|$agent|Config lock probe failed|docker exec could not look at the locked files of ${cname}, so nothing says whether the lock holds." ;;
  esac
done
# <<< config-lock
# Invariant 17 precondition: the compose file itself still carries the shadow.
if ! grep -q "empty.env:/home/node/.openclaw/docker.env:ro" /opt/openclaw/docker-compose.yml 2>/dev/null; then
  em "ISSUE|P1|$H|host|Compose file lost the secrets shadow line|/opt/openclaw/docker-compose.yml no longer mounts empty.env over docker.env. Every agent recreated from it will see its real secrets. Reconcile /opt/openclaw to the repo compose (which carries the line for both services)."
fi
# >>> shadow-source (OB-43): the mount source must be a regular, zero-byte, non-symlink file.
# Missing = the next hand recreate makes docker create a DIRECTORY there and the container dies
# at start. -L first: -d/-f/-s follow symlinks. SHADOW_SRC exists for the test only.
_shadow="${SHADOW_SRC:-/opt/openclaw/empty.env}"
if [ -L "$_shadow" ]; then
  em "ISSUE|P1|$H|host|Shadow source is a symlink|$_shadow is a symlink; compose would mount whatever it points at as every agent's secrets file, and a repair could write through it. Replace it: rm $_shadow && install -m 444 /dev/null $_shadow"
elif [ -d "$_shadow" ]; then
  em "ISSUE|P1|$H|host|Shadow source is a DIRECTORY|$_shadow is a directory (docker creates one when the file is missing). Every container recreated now dies at start with 'not a directory'. Fix: rmdir $_shadow && install -m 444 /dev/null $_shadow"
elif [ ! -e "$_shadow" ]; then
  em "ISSUE|P1|$H|host|Shadow source file is MISSING|$_shadow does not exist. A dashboard deploy recreates it (dashboard#386) and deploy.sh refuses, but any other compose up makes docker create a directory there and the container dies at start. Fix: install -m 444 /dev/null $_shadow"
elif [ ! -f "$_shadow" ]; then
  em "ISSUE|P1|$H|host|Shadow source is not a regular file|$_shadow exists but is not a regular file. Replace it: rm $_shadow && install -m 444 /dev/null $_shadow"
elif [ -s "$_shadow" ]; then
  em "ISSUE|P1|$H|host|Shadow source file is NOT empty|$_shadow has content; every container mounts it AS its secrets file, so its content is fleet-visible. Truncate it: : > $_shadow"
fi
# <<< shadow-source

# ── D3. GLOBAL HOST — Core APIs + file mode ──────────────────────────────────
# /opt/openclaw/.env is the Global Host: the dashboard seeds every new Agent's
# docker.env with its Core API lines (only those, since the dashboard's
# coreApiLines), so what sits here is what every new Agent starts with, and
# anything else here has no reader. Checked against the Core APIs, defined in the
# DASHBOARD repo (lib/agent-constants.ts GLOBAL_KEYS, docs/TERMINOLOGY.md
# "Core APIs"). Nothing syncs the two repos — if that list changes, change this
# one in the same PR. Key NAMES only are ever emitted, never a value.
GLOBAL_ENV=/opt/openclaw/.env
CORE_APIS="OPENROUTER_API_KEY VENICE_API_KEY OPENAI_API_KEY BRAVE_API_KEY ELEVENLABS_API_KEY NVIDIA_API_KEY"
# In GLOBAL_KEYS too (dashboard #443) but on no host yet: allowed here, not required. The dashboard
# copies exactly the GLOBAL_KEYS names into a new Agent, so none of them may be reported as extra.
CORE_APIS_OPTIONAL="ANTHROPIC_API_KEY"
if [ ! -f "$GLOBAL_ENV" ]; then
  em "ISSUE|P1|$H|host|No Global Host env file|${GLOBAL_ENV} is missing, so a new Agent on this host is seeded from nothing."
else
  gmode=$(stat -c '%a' "$GLOBAL_ENV" 2>/dev/null || echo '?')
  if [ "$gmode" != "600" ]; then
    em "ISSUE|P2|$H|host|Global Host env is not mode 600|${GLOBAL_ENV} is mode ${gmode}, readable beyond root, and it holds every Core API key. No container mounts it, so this is defense-in-depth rather than a live leak. Fix: chmod 600 ${GLOBAL_ENV}"
  fi
  gkeys=$(grep -oE '^[A-Za-z_][A-Za-z0-9_]*=' "$GLOBAL_ENV" 2>/dev/null | tr -d '=' | sort -u)
  gmissing=""
  for k in $CORE_APIS; do
    grep -qx "$k" <<< "$gkeys" || gmissing="${gmissing} ${k}"
  done
  [ -n "$gmissing" ] && em "ISSUE|P1|$H|host|Global Host is missing Core APIs|Absent:${gmissing} — every Agent seeded on this host from now on starts without them. The Core APIs are defined in docs/TERMINOLOGY.md in the dashboard repo."
  gextra=""
  for k in $gkeys; do
    case "$k" in OPENCLAW_*) continue ;; esac
    grep -qx "$k" <<< "$(tr ' ' '\n' <<< "$CORE_APIS $CORE_APIS_OPTIONAL")" || gextra="${gextra} ${k}"
  done
  [ -n "$gextra" ] && em "ISSUE|P1|$H|host|Global Host carries non-Core-API secrets|Extra keys:${gextra} — the Global Host must hold ONLY the Core APIs plus this server own OPENCLAW_* settings (docs/TERMINOLOGY.md, Global Host). The dashboard copies only the Core API lines into a new Agent, so an extra key here has no reader: a per-Agent or per-person credential belongs in that Agent own docker.env instead."
fi

# ── D4. ENV SOURCE — every container value comes from its own docker.env ─────
# The mirror of the file -> container check above. Compose fills every `${NAME}`
# from the CALLING SHELL before --env-file (measured 2026-09-10 and 2026-09-30),
# so a recreate run from a shell that exports NAME hands this agent that value:
# another agent's key, or one it was never given. A Ceyo agent held 18 such keys
# on 2026-09-09 (dashboard #543). Checked by SYMPTOM, so it needs no list of
# callers: Compose itself renders the agent's own docker.env with an EMPTY
# environment, and every non-empty value in the container must equal the render.
# Compose does the parsing (quotes, comments, `$` in a value), so nothing here
# can disagree with it. Every gateway, openclaw and hermes, running or not: the
# watchdog restarts a stopped one with the environment it was made with.
# Values are compared in memory; only key NAMES are ever printed
# (dashboard plan agent-keys-own-file-only, HK3).
python3 - "$H" <<'PYENV' || em "ISSUE|P2|$H|host|Env source check crashed|The D4 block of the diagnostic exited with an error, so no container was compared with its own docker.env on this host. Run it by hand to see why."
import json, os, re, subprocess, sys

H = sys.argv[1]
ROOT = os.environ.get("ENV_SOURCE_ROOT", "/root")  # a test points this at a fixture
CLEAN = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": os.environ.get("HOME", "/root")}
KIND = re.compile(r"-(openclaw|hermes)-gateway-1$")


def run(*cmd, **kw):
    return subprocess.run(cmd, capture_output=True, text=True, **kw)


ps = run("docker", "ps", "-a", "--format", "{{.Names}}")
names = sorted(n for n in ps.stdout.split() if KIND.search(n))
compared = 0
for cname in names:
    agent, kind = KIND.sub("", cname), KIND.search(cname).group(1)
    own = f"{ROOT}/.{kind}/agents/{agent}/docker.env"
    fix = (f"recreate it from a CLEAN environment so the file is the only source: cd /opt/{kind} && "
           f'env -i PATH="$PATH" HOME="$HOME" docker compose -p {agent} --env-file {own} up -d --force-recreate {kind}-gateway')
    if not os.path.isfile(own):
        print(f"ISSUE|P1|{H}|{agent}|Container has no docker.env of its own|{cname} exists but {own} does not, so every key it holds came from somewhere else: the shell that ran Compose, or the host-wide env file. Deploy it from the dashboard, which writes its own file.")
        continue
    try:
        config = json.loads(run("docker", "inspect", cname).stdout)[0]["Config"]
        labels = config.get("Labels") or {}
        live = dict(e.split("=", 1) for e in config.get("Env") or [] if "=" in e)
        svc = labels.get("com.docker.compose.service") or f"{kind}-gateway"
        render = run("docker", "compose", "--project-name", agent, "--env-file", own, "config", "--format", "json",
                     cwd=labels.get("com.docker.compose.project.working_dir") or f"/opt/{kind}", env=CLEAN)
        want = json.loads(render.stdout)["services"][svc].get("environment") or {}
    except Exception as e:
        # the exception's type only: its text could quote a line of the file
        print(f"ISSUE|P2|{H}|{agent}|Env source check failed|{cname} could not be compared with {own} ({type(e).__name__}): docker inspect or the Compose render gave nothing usable.")
        continue
    compared += 1
    # `config` doubles every `$` it prints. A name the render does not carry is not Compose's to
    # pass. An EMPTY container value is not compared: a key missing from the container is the
    # file -> container check's finding, and a line added to the Compose file after the container
    # was made (CODEX_HOME on 11 of 2ndClaw's, 2026-09-30) would read as a key the agent lost.
    holds = sorted(n for n, v in want.items() if live.get(n) and live[n] != (v or "").replace("$$", "$"))
    if holds:
        print(f"ISSUE|P1|{H}|{agent}|Container holds a value its own docker.env does not|Non-empty in {cname} but absent from, or different in, its own docker.env: {' '.join(holds)} - so either the value came from the shell that ran Compose (it prefers exported variables over --env-file) and the agent runs a key it was not given, or the key was changed or removed in the file after the container was made and the old one is still live. Fix: {fix} - and if nobody changed the file, find which shell exported the name (a sourced ops.env, an export left from another step) before it happens again.")
state = "ok" if ps.returncode == 0 and compared == len(names) else "warn"
print(f"METRIC|{H}|env-source|{compared} of {len(names)} gateway containers compared with their own docker.env|{state}")
if ps.returncode != 0:
    print(f"ISSUE|P2|{H}|host|Env source check failed|docker ps exited {ps.returncode}, so no container was compared with its own docker.env on this host.")
PYENV

# ── D5. MOUNT SOURCES — every bind mount still has its host path ─────────────
# A container keeps running after the host path it mounts is deleted: it holds
# the old copy. At its next start docker cannot find the path, so it refuses to
# start the container or mounts a new empty directory in its place. Seen on
# DevAgents 2026-12-02: a stack was started from a git worktree, the worktree was
# removed weeks later, nothing looked wrong, and at the next host reboot the
# stack's proxy did not come back. Two findings, for EVERY container that is
# running or that docker restarts by itself (restart policy always /
# unless-stopped), gateways and everything else:
#   P1  a bind source that no longer exists (the next start fails);
#   P2  a bind source inside a linked git worktree (removing the worktree, which
#       is routine, makes it the P1 above).
# A linked worktree is a folder whose `.git` is a FILE pointing into
# <repo>/.git/worktrees/. A repo's own checkout (a `.git` directory) is not
# reported: it is not removed in a cleanup. Reads paths only, never file content.
python3 - "$H" <<'PYMNT' || em "ISSUE|P2|$H|host|Mount source check crashed|The D5 block of the diagnostic exited with an error, so no container's bind mounts were checked on this host. Run it by hand to see why."
import json, os, subprocess, sys

H = sys.argv[1]
SELF_START = ("always", "unless-stopped")


def run(*cmd):
    return subprocess.run(cmd, capture_output=True, text=True)


def clean(s):
    # a `|` or a newline would break the ISSUE line and the bug_list table
    return str(s).replace("|", "?").replace("\n", " ")


def worktree_of(path):
    """The linked git worktree holding path, or None. Stops at the first .git on the way up."""
    d = path if os.path.isdir(path) else os.path.dirname(path)
    while True:
        g = os.path.join(d, ".git")
        if os.path.isdir(g):
            return None
        if os.path.isfile(g):
            try:
                with open(g, encoding="utf-8", errors="replace") as f:
                    head = f.read(4096)
            except OSError:
                return None
            return d if head.startswith("gitdir:") and "/worktrees/" in head else None
        up = os.path.dirname(d)
        if up == d:
            return None
        d = up


def listed(paths):
    paths = sorted(set(paths))
    return ", ".join(clean(p) for p in paths[:3]) + (f" and {len(paths) - 3} more" if len(paths) > 3 else "")


ps = run("docker", "ps", "-aq", "--no-trunc")
ids = ps.stdout.split()
found = []
if ids:
    try:
        # exits 1 when a container went away since `ps`, and still prints the others
        found = json.loads(run("docker", "inspect", *ids).stdout or "[]")
    except ValueError:
        found = []
checked = 0
for c in found:
    name = clean((c.get("Name") or "?").lstrip("/"))
    status = (c.get("State") or {}).get("Status") or "?"
    policy = ((c.get("HostConfig") or {}).get("RestartPolicy") or {}).get("Name") or "no"
    if status != "running" and policy not in SELF_START:
        continue  # a stopped one-off: nothing starts it again
    checked += 1
    missing, in_tree = [], {}
    for m in c.get("Mounts") or []:
        src = m.get("Source")
        if m.get("Type") != "bind" or not src:
            continue
        if not os.path.exists(src):
            missing.append(src)
            continue
        tree = worktree_of(src)
        if tree:
            in_tree.setdefault(tree, []).append(src)
    if missing:
        print(f"ISSUE|P1|{H}|host|Container mounts a host path that no longer exists|{name} ({clean(status)}, restart policy {clean(policy)}) mounts {listed(missing)}, which is gone from the host. A running container still holds the old copy, but at its next start or a host reboot docker refuses to start it or mounts an empty directory in its place. Put the path back, or recreate the container from a folder that has it.")
    for tree, srcs in sorted(in_tree.items()):
        print(f"ISSUE|P2|{H}|host|Container mounts a path inside a git worktree|{name} mounts {listed(srcs)} from the worktree {clean(tree)}. Removing that worktree deletes the path under the container, and its next start fails. Run this stack from a folder that is not a worktree, then recreate the container.")
whole = ps.returncode == 0 and len(found) == len(ids)
print(f"METRIC|{H}|mount-sources|{checked} containers checked for missing or worktree bind-mount sources|{'ok' if whole else 'warn'}")
if not whole:
    print(f"ISSUE|P2|{H}|host|Mount source check failed|docker ps exited {ps.returncode} and docker inspect answered for {len(found)} of {len(ids)} containers, so some bind mounts were not checked on this host.")
PYMNT

em "METRIC|$H|reachable|yes|ok"
REMOTE
}

# ── Run probes ───────────────────────────────────────────────────────────────
TMP="$(mktemp "${TMPDIR:-/tmp}/agdiag.XXXXXX")"; FAILS="$(mktemp "${TMPDIR:-/tmp}/agfails.XXXXXX")"; trap 'rm -f "$TMP" "$FAILS"' EXIT
echo "AgentGlob fleet diagnostic — $(date '+%Y-%m-%d %H:%M:%S %Z')"
echo "Hosts:$SELECT    log-window: ${LOG_SINCE}"
[[ "$PRIVATE_OK" = 1 ]] \
  || echo "ISSUE|P1|private|-|Private servers not checked|Hetzner could not be asked which Private servers exist, so none was scanned. Check the token on DevAgents (private_servers.py)." >>"$TMP"
for h in $SELECT; do
  ip="$(host_ip "$h")"
  if [[ -z "$ip" ]]; then echo "ISSUE|P0|$h|-|Unknown host|No IP mapping for '$h'." >>"$TMP"; continue; fi
  out="$(remote_probe "$h" "$ip")"
  if [[ -n "$out" ]]; then
    printf '%s\n' "$out" >>"$TMP"
    # `reachable` is the probe's LAST line. Without it the probe ended early (a script error, a
    # timeout, a dropped connection) and every check after that point did not run. Its stderr is
    # dropped, and the lines that did come back make the report look normal: from 2026-10-14 to
    # 2026-12-04 a syntax error cut the probe after the server-health section on every host.
    grep -q "^METRIC|$h|reachable|" <<< "$out" \
      || echo "ISSUE|P0|$h|-|Scan stopped part-way|The probe on this host ended before its last line, so the checks after that point did NOT run and their silence means nothing. Run the probe by hand with its errors shown to see why." >>"$TMP"
    # Failed model calls in the last 24 h: an Agent whose provider refuses it still looks healthy above.
    fails="$(ssh -i "$SSH_KEY" -o ConnectTimeout=15 -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o HostKeyAlias="$(host_key_name "$h")" "root@${ip}" \
      "HOST_NAME='${h}' timeout 300 python3 - collect" 2>/dev/null <"$SCRIPT_DIR/model_failures.py")"
    grep '^MODELFAIL' <<< "$fails" >>"$FAILS"
    grep -q "^MODELFAIL_END|$h$" <<< "$fails" \
      || echo "ISSUE|P2|$h|-|Model failure scan did not finish|model_failures.py gave no last line on this host, so failed model calls there are not in this report." >>"$TMP"
  else echo "ISSUE|P0|$h|-|Host unreachable|SSH to ${ip} failed or returned nothing (down, overloaded, or key/network issue)." >>"$TMP"; fi
done

python3 "$SCRIPT_DIR/model_failures.py" report <"$FAILS" >>"$TMP" \
  || echo "ISSUE|P2|-|-|Model failure report failed|model_failures.py report exited with an error, so failed model calls are not in this report." >>"$TMP"

# ── Merge model-connectivity issues (state file from models_connectivity_check.sh,
#    run by cron at 05:50; ignored when stale > 6 h) ───────────────────────────
MODEL_ISSUES_FILE="${MODEL_ISSUES_FILE:-/var/tmp/agentglob-model-issues.txt}"
if [[ -f "$MODEL_ISSUES_FILE" && -n "$(find "$MODEL_ISSUES_FILE" -mmin -360 2>/dev/null)" ]]; then
  grep '^ISSUE|' "$MODEL_ISSUES_FILE" >>"$TMP" 2>/dev/null || true
fi

# ── Merge dependency-audit issues (state file from deps-audit-cron.sh, 05:45;
#    an absent/stale file is itself a P2 — silence must not hide a dead audit) ─
DEPS_ISSUES_FILE="${DEPS_ISSUES_FILE:-/var/tmp/agentglob-deps-issues.txt}"
if [[ -f "$DEPS_ISSUES_FILE" && -n "$(find "$DEPS_ISSUES_FILE" -mmin -360 2>/dev/null)" ]]; then
  grep '^ISSUE|' "$DEPS_ISSUES_FILE" >>"$TMP" 2>/dev/null || true
else
  echo "ISSUE|P2|deps|-|Dependency audit missing|state file absent or >6h old — the 05:45 deps-audit cron did not run or failed." >>"$TMP"
fi

# ── A+B report ───────────────────────────────────────────────────────────────
echo; echo "════════ A+B. SERVER HEALTH & AGENT STATUS ════════"
for h in $SELECT; do
  echo; echo "── $(host_label "$h") ($(host_ip "$h")) ──"
  grep "^METRIC|$h|" "$TMP" | while IFS='|' read -r _ host name value st; do
    mark='  ok '; [ "$st" = warn ] && mark=' WARN'; [ "$st" = crit ] && mark=' CRIT'; [ "$st" = hold ] && mark=' HOLD'
    printf '  [%s] %-30s %s\n' "$mark" "$name" "$value"
  done
done

# ── C+D issues, prioritised (sort P0→P3, then by host) ───────────────────────
ISSUES=()
while IFS= read -r _l; do [[ -n "$_l" ]] && ISSUES+=("$_l"); done \
  < <(grep '^ISSUE|' "$TMP" | sort -t'|' -k2,2 -k3,3)

echo; echo "════════ C+D. ISSUES (prioritised) ════════"
if [[ ${#ISSUES[@]} -eq 0 ]]; then
  echo "  ✓ No issues detected. Fleet is healthy."
else
  c0=0; c1=0; c2=0; c3=0
  for line in "${ISSUES[@]}"; do
    IFS='|' read -r _ sev host agent title detail <<<"$line"
    case "$sev" in P0) c0=$((c0+1));; P1) c1=$((c1+1));; P2) c2=$((c2+1));; P3) c3=$((c3+1));; esac
    printf '  %s  [%s/%s] %s\n          %s\n' "$sev" "$host" "$agent" "$title" "$detail"
  done
  echo; echo "  Totals: P0=${c0}  P1=${c1}  P2=${c2}  P3=${c3}"
fi

# ── E. write bug_list.md AUTOSCAN block ──────────────────────────────────────
if [[ $WRITE -eq 1 ]]; then
  gen="$(mktemp "${TMPDIR:-/tmp}/agdiag.XXXXXX")"
  {
    echo "_Last automated scan: $(date '+%Y-%m-%d %H:%M:%S %Z') · hosts:${SELECT}_"
    echo
    if [[ ${#ISSUES[@]} -eq 0 ]]; then
      echo "✓ No issues detected by the last scan."
    else
      echo "| Pri | Host | Agent | Issue | Detail |"
      echo "|-----|------|-------|-------|--------|"
      for line in "${ISSUES[@]}"; do
        IFS='|' read -r _ sev host agent title detail <<<"$line"
        echo "| ${sev} | ${host} | ${agent} | ${title} | ${detail} |"
      done
    fi
  } >"$gen"

  if [[ -f "$BUG_LIST" ]] && grep -q 'AUTOSCAN:START' "$BUG_LIST"; then
    awk -v genf="$gen" '
      BEGIN{ while((getline l < genf)>0) g=g l ORS }
      /AUTOSCAN:START/{ print; print ""; printf "%s", g; skip=1; next }
      /AUTOSCAN:END/{ print ""; skip=0; print; next }
      !skip{ print }
    ' "$BUG_LIST" >"${BUG_LIST}.new" && mv "${BUG_LIST}.new" "$BUG_LIST"
    echo; echo "→ Updated AUTOSCAN block in ${BUG_LIST}"
  else
    echo; echo "WARN: ${BUG_LIST} missing or has no AUTOSCAN markers — not written." >&2
  fi
  rm -f "$gen"
fi
