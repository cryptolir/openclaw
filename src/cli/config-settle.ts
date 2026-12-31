import fs from "node:fs";
import { readConfigFileSnapshot } from "../config/config.js";
import { INCLUDE_KEY } from "../config/includes.js";
import {
  migrateLegacyConfigFile,
  persistPluginAutoEnable,
  readValidConfigSnapshot,
} from "../gateway/startup-config.js";
import type { RuntimeEnv } from "../runtime.js";
import { isPlainObject } from "../utils.js";

const ENV_REF = /\$\{([A-Z_][A-Z0-9_]*)\}/g;

function hasInclude(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(hasInclude);
  }
  return isPlainObject(value) && (INCLUDE_KEY in value || Object.values(value).some(hasInclude));
}

/** The checks want an address in some fields (`cron.webhook`) and a plain word in others. */
const STAND_INS = [
  (name: string) => `https://settle-stand-in.invalid/${name}`,
  (name: string) => `settle-stand-in-${name}`,
];

/**
 * A config may name a key as `${NAME}`. Settle runs without keys, so each missing one gets a stand-in
 * for this process only: the first kind with which the config is valid. The writer puts `${NAME}` back;
 * `assertNoStandIns` proves that it did.
 */
async function standInForMissingEnv(raw: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  const missing = [...new Set([...raw.matchAll(ENV_REF)].map(([, name]) => name))].filter(
    (name) => !env[name],
  );
  if (missing.length === 0) {
    return [];
  }
  for (const standIn of STAND_INS) {
    for (const name of missing) {
      env[name] = standIn(name);
    }
    const snapshot = await readConfigFileSnapshot();
    if (snapshot.valid || snapshot.legacyIssues.length > 0) {
      break;
    }
  }
  return missing.map((name) => env[name] ?? "");
}

function assertNoStandIns(configPath: string, before: string, standIns: string[]): void {
  const after = fs.readFileSync(configPath, "utf-8");
  if (standIns.some((value) => after.includes(value) && !before.includes(value))) {
    fs.writeFileSync(configPath, before);
    throw new Error("Settle would have lost a ${NAME} reference. The config is unchanged.");
  }
}

export async function settleConfigFile(): Promise<{ changes: string[] }> {
  const first = await readConfigFileSnapshot();
  if (!first.exists || first.raw === null || first.raw === undefined) {
    throw new Error(`No readable config at ${first.path}.`);
  }
  if (hasInclude(first.parsed)) {
    throw new Error(`The config uses ${INCLUDE_KEY}. Put everything in one file first.`);
  }
  const standIns = await standInForMissingEnv(first.raw, process.env);
  const changes = await migrateLegacyConfigFile(
    standIns.length > 0 ? await readConfigFileSnapshot() : first,
  );
  changes.push(...(await persistPluginAutoEnable(await readValidConfigSnapshot())));
  assertNoStandIns(first.path, first.raw, standIns);
  return { changes };
}

/**
 * What this image can live with, for the dashboard: 2 = `exec-approvals.json` may be root's too, and
 * OPENCLAW_CONFIG_LOCK is known. An older image prints no number, and the dashboard won't lock on it.
 */
const CONFIG_LOCK_STAGE = 2;

/** Prints one JSON line, for the dashboard. Change notes name settings, never their values. */
export async function runConfigSettle(runtime: RuntimeEnv): Promise<void> {
  try {
    const { changes } = await settleConfigFile();
    runtime.log(JSON.stringify({ ok: true, changes, lockStage: CONFIG_LOCK_STAGE }));
  } catch (err) {
    runtime.error(
      JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }),
    );
    runtime.exit(1);
  }
}
