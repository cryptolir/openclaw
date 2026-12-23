import { formatCliCommand } from "../cli/command-format.js";
import {
  type ConfigFileSnapshot,
  migrateLegacyConfig,
  readConfigFileSnapshot,
  writeConfigFile,
} from "../config/config.js";
import { applyPluginAutoEnable } from "../config/plugin-auto-enable.js";

/**
 * The config writes a gateway start makes by itself. Shared with `openclaw config settle`, which makes
 * the same writes ahead of the start for an Agent whose config the gateway can't write.
 */
export async function migrateLegacyConfigFile(snapshot: ConfigFileSnapshot): Promise<string[]> {
  if (snapshot.legacyIssues.length === 0) {
    return [];
  }
  const { config: migrated, changes } = migrateLegacyConfig(snapshot.parsed);
  if (!migrated) {
    throw new Error(
      `Legacy config entries detected but auto-migration failed. Run "${formatCliCommand("openclaw doctor")}" to migrate.`,
    );
  }
  await writeConfigFile(migrated);
  return changes;
}

export async function readValidConfigSnapshot(): Promise<ConfigFileSnapshot> {
  const snapshot = await readConfigFileSnapshot();
  if (snapshot.exists && !snapshot.valid) {
    const issues =
      snapshot.issues.length > 0
        ? snapshot.issues.map((issue) => `${issue.path || "<root>"}: ${issue.message}`).join("\n")
        : "Unknown validation issue.";
    throw new Error(
      `Invalid config at ${snapshot.path}.\n${issues}\nRun "${formatCliCommand("openclaw doctor")}" to repair, then retry.`,
    );
  }
  return snapshot;
}

export async function persistPluginAutoEnable(snapshot: ConfigFileSnapshot): Promise<string[]> {
  const { config, changes } = applyPluginAutoEnable({ config: snapshot.config, env: process.env });
  if (changes.length > 0) {
    await writeConfigFile(config);
  }
  return changes;
}
