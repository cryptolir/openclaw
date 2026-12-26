#!/usr/bin/env bash
set -euo pipefail

# ─── OpenClaw Gateway — Deploy to Hetzner ────────────────────────────────────
#
# Usage:
#   ./deploy.sh <tag> [server]
#
# Deploys a tagged image to a Hetzner production server by:
#   1. Checking for port conflicts across all agents
#   2. Pulling the image on the target server
#   3. Updating OPENCLAW_IMAGE in each agent's docker.env
#   4. Rolling out one agent at a time with health checks
#   5. Rolling back on failure
#
# Arguments:
#   tag     - Image tag to deploy (e.g. v2026.04.05.1)
#   server  - SSH host alias: 1stclaw (EU, default), 2ndclaw (US), or "all"
#
# Prerequisites:
#   - SSH config with 1stclaw and 2ndclaw host entries on this machine
#   - Target server has docker + compose installed
#   - Target server can pull from Artifact Registry

REGISTRY="europe-west1-docker.pkg.dev/gold-verve-459312-e7/openclaw-gateway/gateway"
AGENTS_DIR="/root/.openclaw/agents"
COMPOSE_DIR="/opt/openclaw"
KEY_GUARD_DIR="/root/.openclaw/key-guard"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Rollback depth kept by the pre-pull image prune (see prune-gateway-images.sh).
KEEP_RECENT=2

# ── Args ──────────────────────────────────────────────────────────────────────
if [[ -z "${1:-}" ]]; then
  echo "Usage: deploy.sh <tag> [server|all]" >&2
  echo "  server: 1stclaw (EU), 2ndclaw (US), or 'all' (default)" >&2
  exit 1
fi

TAG="$1"
IMAGE="${REGISTRY}:${TAG}"
TARGET="${2:-all}"

if [[ "$TARGET" == "all" ]]; then
  SERVERS=(1stclaw 2ndclaw)
elif [[ "$TARGET" == "1stclaw" || "$TARGET" == "2ndclaw" ]]; then
  SERVERS=("$TARGET")
else
  echo "ERROR: Unknown server '$TARGET'. Use 1stclaw, 2ndclaw, or all." >&2
  exit 1
fi

# ── Port conflict check (runs on remote) ─────────────────────────────────────
check_ports_remote() {
  local server="$1"
  ssh "$server" bash <<'EOF'
AGENTS_DIR="/root/.openclaw/agents"
declare -A SEEN=()
CONFLICTS=0
for env_file in "$AGENTS_DIR"/*/docker.env; do
  [ -f "$env_file" ] || continue
  agent=$(basename "$(dirname "$env_file")")
  for key in OPENCLAW_GATEWAY_PORT OPENCLAW_BRIDGE_PORT; do
    port=$(grep -E "^${key}=" "$env_file" 2>/dev/null | cut -d= -f2 || true)
    [ -z "$port" ] && continue
    label="${key}:${port}"
    if [ -n "${SEEN[$label]:-}" ]; then
      echo "CONFLICT: Port $port ($key) used by both '${SEEN[$label]}' and '$agent'"
      CONFLICTS=$((CONFLICTS + 1))
    else
      SEEN[$label]="$agent"
    fi
  done
done
exit $CONFLICTS
EOF
}

# ── Deploy one server ────────────────────────────────────────────────────────
deploy_server() {
  local server="$1"
  local rolled=0
  local failed=0
  local skipped=0
  local failed_list=""

  echo ""
  echo "======================================================"
  echo "  Deploying ${TAG} to ${server}"
  echo "======================================================"

  # Step 1: Port conflict check
  echo ""
  echo "-> Checking for port conflicts..."
  if ! check_ports_remote "$server"; then
    echo "ERROR: Port conflicts on $server. Fix before deploying." >&2
    return 1
  fi
  echo "  OK: No port conflicts"

  # Step 1.5: Free disk — prune old, unused gateway images before pulling so the
  # pull never fails on "no space left" (image drift; each pull adds ~8.5 G).
  # Keeps in-use + the most-recent tags; all tags are re-pullable from the registry.
  echo ""
  echo "-> Pruning old unused gateway images on ${server}..."
  ssh "$server" "bash -s -- ${KEEP_RECENT}" < "${SCRIPT_DIR}/prune-gateway-images.sh" \
    || echo "  WARN: prune step failed (continuing)"

  # Step 2: Pull image
  echo ""
  echo "-> Pulling image ${IMAGE}..."
  if ! ssh "$server" "docker pull ${IMAGE}"; then
    echo "ERROR: Failed to pull image on $server" >&2
    return 1
  fi
  echo "  OK: Image pulled"

  # Step 2b: The secrets shadow source must exist before any compose up —
  # docker-compose.yml bind-mounts /opt/openclaw/empty.env over each agent
  # container docker.env (dashboard#359 Rev 28). A missing source would make
  # docker create it as a DIRECTORY, breaking the mount.
  ssh "$server" "touch ${COMPOSE_DIR}/empty.env && chmod 444 ${COMPOSE_DIR}/empty.env && [ ! -s ${COMPOSE_DIR}/empty.env ]" || {
    echo "  ERROR: ${COMPOSE_DIR}/empty.env missing or NON-EMPTY on $server - refusing to deploy"
    return 1
  }

  # Step 2c: Does this image know the key guard? An Agent behind the guard holds only stand-in keys, so on an
  # image that does not know it every AI call would fail. No clear answer counts as "no". Only grep runs.
  # --init: without it grep is process 1 and ignores the time limit.
  local knows_guard=no
  if ssh "$server" "N=key-guard-look-\$\$; timeout -k 10 60 docker run --rm --init --name \$N --pull never --network none --cap-drop ALL --security-opt no-new-privileges --memory 256m --pids-limit 32 --entrypoint grep ${IMAGE} -rqsF venice.key-guard:8787 /app/dist < /dev/null; RC=\$?; docker rm -f \$N >/dev/null 2>&1; exit \$RC"; then
    knows_guard=yes
  fi
  echo "  Image knows the key guard: ${knows_guard}"

  # Step 3: Discover agents (only directories that contain a docker.env)
  echo ""
  echo "-> Discovering agents..."
  local agents
  agents=$(ssh "$server" "for d in ${AGENTS_DIR}/*/; do [ -f \"\${d}docker.env\" ] && basename \"\$d\"; done")
  local agent_count
  agent_count=$(echo "$agents" | wc -l | tr -d ' ')
  echo "  Found ${agent_count} agents"

  # Step 4: Roll out one at a time
  echo ""
  for agent in $agents; do
    local env_file="${AGENTS_DIR}/${agent}/docker.env"

    # Behind the key guard: skipped, not failed, and the roll goes on. An unanswered question skips too.
    if [[ "$knows_guard" == no ]]; then
      local guard
      guard=$(ssh "$server" "[ -e '${KEY_GUARD_DIR}/agents/${agent}.env' ] && echo guarded || echo none" || echo unknown)
      if [[ "$guard" != none ]]; then
        if [[ "$guard" == guarded ]]; then
          echo "  SKIPPED: ${agent} is behind the key guard and ${TAG} does not know it. Turn the Key guard off first." >&2
        else
          echo "  SKIPPED: could not check if ${agent} is behind the key guard." >&2
        fi
        skipped=$((skipped + 1))
        TOTAL_SKIPPED=$((TOTAL_SKIPPED + 1))
        continue
      fi
    fi

    # Save current image for rollback and overwrite detection
    local prev_image
    prev_image=$(ssh "$server" "grep '^OPENCLAW_IMAGE=' '${env_file}' 2>/dev/null | cut -d= -f2" || echo "")

    # Warn if we're overwriting a different image than what we're deploying
    if [[ -n "$prev_image" && "$prev_image" != "$IMAGE" ]]; then
      echo "  ⚠️  WARNING: ${agent} is currently running a different image"
      echo "       Running: ${prev_image}"
      echo "       New:     ${IMAGE}"
    fi

    # Update image
    ssh "$server" "sed -i 's|^OPENCLAW_IMAGE=.*|OPENCLAW_IMAGE=${IMAGE}|' '${env_file}'"

    # Recreate container
    echo "  -> Rolling ${agent}..."
    ssh "$server" "cd ${COMPOSE_DIR} && docker compose -p '${agent}' --env-file '${env_file}' up -d openclaw-gateway 2>&1" || true

    # Health check: verify container is running
    local healthy=false
    for _ in 1 2 3; do
      sleep 5
      local status
      status=$(ssh "$server" "docker inspect --format='{{.State.Status}}' '${agent}-openclaw-gateway-1' 2>/dev/null" || echo "missing")
      if [[ "$status" == "running" ]]; then
        healthy=true
        break
      fi
    done

    if [[ "$healthy" == true ]]; then
      echo "     OK: ${agent} running"
      rolled=$((rolled + 1))
    else
      echo "     FAIL: ${agent} not healthy -- rolling back" >&2
      failed=$((failed + 1))
      failed_list="${failed_list} ${agent}"
      # Rollback
      if [[ -n "$prev_image" ]]; then
        ssh "$server" "sed -i 's|^OPENCLAW_IMAGE=.*|OPENCLAW_IMAGE=${prev_image}|' '${env_file}'"
        ssh "$server" "cd ${COMPOSE_DIR} && docker compose -p '${agent}' --env-file '${env_file}' up -d openclaw-gateway 2>&1" || true
        echo "     Rolled back ${agent} to ${prev_image}"
      fi
    fi
  done

  # Summary
  echo ""
  echo "------------------------------------------------------"
  echo "  ${server}: ${rolled} rolled, ${failed} failed, ${skipped} skipped"
  if [[ $failed -gt 0 ]]; then
    echo "  Failed agents:${failed_list}"
    echo "------------------------------------------------------"
    return 1
  fi
  echo "------------------------------------------------------"
  return 0
}

# ── Main ──────────────────────────────────────────────────────────────────────
echo "======================================================"
echo "  OpenClaw Deploy"
echo "  Tag:     ${TAG}"
echo "  Image:   ${IMAGE}"
echo "  Targets: ${SERVERS[*]}"
echo "======================================================"

OVERALL_FAIL=0
TOTAL_SKIPPED=0
for server in "${SERVERS[@]}"; do
  deploy_server "$server" || OVERALL_FAIL=1
done

echo ""
if [[ $OVERALL_FAIL -eq 0 ]]; then
  if [[ $TOTAL_SKIPPED -gt 0 ]]; then
    echo "Done, but ${TOTAL_SKIPPED} Agent(s) were skipped and keep their version. See SKIPPED above."
  else
    echo "All deployments succeeded."
  fi
else
  echo "Some deployments had failures. Check output above." >&2
  exit 1
fi
