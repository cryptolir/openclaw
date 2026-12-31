import fs from "node:fs";
import path from "node:path";

/**
 * Config lock (dashboard plan docs/plans/active/config-lock.md): `openclaw.json` belongs to another
 * user (root) and sits in a sticky folder of that user, so this process can read it but not change it.
 */
export class ConfigLockedError extends Error {
  readonly code = "CONFIG_LOCKED";
  constructor() {
    super("This Agent's settings are locked. Change them in the dashboard.");
    this.name = "ConfigLockedError";
  }
}

export function isConfigLockedError(err: unknown): err is ConfigLockedError {
  return err instanceof ConfigLockedError;
}

/**
 * Both halves matter. A file of another user in OUR folder is not locked: we may still rename over it,
 * and saves there keep working as before.
 */
export function isConfigLocked(
  configPath: string,
  deps: { fs?: Pick<typeof fs, "statSync">; uid?: number } = {},
): boolean {
  const uid = deps.uid ?? process.geteuid?.();
  if (uid === undefined || uid === 0) {
    return false;
  }
  const stat = (deps.fs ?? fs).statSync;
  try {
    const dir = stat(path.dirname(configPath));
    return (dir.mode & 0o1000) !== 0 && dir.uid !== uid && stat(configPath).uid !== uid;
  } catch {
    return false;
  }
}

/**
 * Stage 2 (config-lock.md §4): compose sets this on a locked Agent, so the Agent can't turn it off for the
 * next start. Then the gateway loads only plugins and hooks that root owns.
 */
export function isConfigLockEnforced(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OPENCLAW_CONFIG_LOCK === "1";
}

/** Under the lock, code the Agent could have written is not loaded: root must own every path, and only root may write it. */
export function allowedByConfigLock(paths: string[]): boolean {
  return (
    !isConfigLockEnforced() ||
    paths.every((p) => {
      const stat = fs.statSync(p, { throwIfNoEntry: false });
      return stat?.uid === 0 && (stat.mode & 0o022) === 0;
    })
  );
}
