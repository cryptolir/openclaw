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

/**
 * A config may name a key as `${NAME}`. Settle runs without keys, so each missing one gets a stand-in
 * for this process only. The writer puts `${NAME}` back; `assertNoStandIns` proves that it did.
 */
function standInForMissingEnv(raw: string, env: NodeJS.ProcessEnv): string[] {
  const standIns: string[] = [];
  for (const [, name] of raw.matchAll(ENV_REF)) {
    if (!env[name]) {
      const value = `settle-stand-in-${name}`;
      env[name] = value;
      standIns.push(value);
    }
  }
  return standIns;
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
  const standIns = standInForMissingEnv(first.raw, process.env);
  const changes = await migrateLegacyConfigFile(
    standIns.length > 0 ? await readConfigFileSnapshot() : first,
  );
  changes.push(...(await persistPluginAutoEnable(await readValidConfigSnapshot())));
  assertNoStandIns(first.path, first.raw, standIns);
  return { changes };
}

/** Prints one JSON line, for the dashboard. Change notes name settings, never their values. */
export async function runConfigSettle(runtime: RuntimeEnv): Promise<void> {
  try {
    const { changes } = await settleConfigFile();
    runtime.log(JSON.stringify({ ok: true, changes }));
  } catch (err) {
    runtime.error(
      JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }),
    );
    runtime.exit(1);
  }
}
