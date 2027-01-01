import { spawn } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";

const DEFAULT_GRACE_MS = 3000;
const MAX_GRACE_MS = 60_000;

/**
 * Best-effort process-tree termination with graceful shutdown.
 * - Windows: use taskkill /T to include descendants. Sends SIGTERM-equivalent
 *   first (without /F), then force-kills if process survives.
 * - Unix: send SIGTERM to process group first, wait grace period, then SIGKILL.
 *
 * This gives child processes a chance to clean up (close connections, remove
 * temp files, terminate their own children) before being hard-killed.
 */
export function killProcessTree(pid: number, opts?: { graceMs?: number }): void {
  if (!Number.isFinite(pid) || pid <= 0) {
    return;
  }

  const graceMs = normalizeGraceMs(opts?.graceMs);

  if (process.platform === "win32") {
    killProcessTreeWindows(pid, graceMs);
    return;
  }

  killProcessTreeUnix(pid, graceMs);
}

function normalizeGraceMs(value?: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_GRACE_MS;
  }
  return Math.max(0, Math.min(MAX_GRACE_MS, Math.floor(value)));
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

type Proc = { pid: number; ppid: number; group: number; started: string };

function readProc(pid: number): Proc | null {
  try {
    // The name (field 2) may hold spaces and brackets: count from behind it.
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return { pid, ppid: Number(f[1]), group: Number(f[2]), started: f[19] };
  } catch {
    return null;
  }
}

/** The process, its group (also when the process itself is gone) and everything they started, parents first. Linux only: empty without /proc. */
function readTree(pid: number): Proc[] {
  let all: Proc[] = [];
  try {
    all = readdirSync("/proc")
      .filter((n) => /^\d+$/.test(n))
      .flatMap((n) => readProc(Number(n)) ?? []);
  } catch {
    return [];
  }
  const tree = all.filter((p) => p.pid === pid || p.group === pid);
  for (const parent of tree) {
    tree.push(...all.filter((p) => p.ppid === parent.pid && !tree.includes(p)));
  }
  return tree;
}

function killEach(tree: Proc[], signal: NodeJS.Signals): void {
  for (const p of tree) {
    // Same start time: the number was not given to another program meanwhile.
    if (readProc(p.pid)?.started !== p.started) {
      continue;
    }
    try {
      process.kill(p.pid, signal);
    } catch {
      // Already gone
    }
  }
}

/**
 * AgentGlob: OpenShell refuses a signal to a process group (EPERM), and killing only the parent leaves its children
 * running. Then they are stopped one by one.
 * @returns the processes when the group was refused, else null: the caller goes on as usual
 */
export function killGroupRefused(pid: number, signal: NodeJS.Signals, err: unknown): Proc[] | null {
  if ((err as NodeJS.ErrnoException)?.code !== "EPERM") {
    return null;
  }
  const tree = readTree(pid);
  if (tree.length === 0) {
    return null;
  }
  killEach(tree, signal);
  return tree;
}

function killProcessTreeUnix(pid: number, graceMs: number): void {
  // Step 1: Try graceful SIGTERM to process group
  try {
    process.kill(-pid, "SIGTERM");
  } catch (err) {
    const tree = killGroupRefused(pid, "SIGTERM", err);
    if (tree) {
      // Read again: something may have been started since.
      setTimeout(() => killEach([...tree, ...readTree(pid)], "SIGKILL"), graceMs).unref();
      return;
    }
    // Process group doesn't exist or we lack permission - try direct
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Already gone
      return;
    }
  }

  // Step 2: Wait grace period, then SIGKILL if still alive
  setTimeout(() => {
    if (isProcessAlive(-pid)) {
      try {
        process.kill(-pid, "SIGKILL");
        return;
      } catch {
        // Fall through to direct pid kill
      }
    }
    if (!isProcessAlive(pid)) {
      return;
    }
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Process exited between liveness check and kill
    }
  }, graceMs).unref(); // Don't block event loop exit
}

function runTaskkill(args: string[]): void {
  try {
    spawn("taskkill", args, {
      stdio: "ignore",
      detached: true,
    });
  } catch {
    // Ignore taskkill spawn failures
  }
}

function killProcessTreeWindows(pid: number, graceMs: number): void {
  // Step 1: Try graceful termination (taskkill without /F)
  runTaskkill(["/T", "/PID", String(pid)]);

  // Step 2: Wait grace period, then force kill only if pid still exists.
  // This avoids unconditional delayed /F kills after graceful shutdown.
  setTimeout(() => {
    if (!isProcessAlive(pid)) {
      return;
    }
    runTaskkill(["/F", "/T", "/PID", String(pid)]);
  }, graceMs).unref(); // Don't block event loop exit
}
