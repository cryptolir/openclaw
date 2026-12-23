import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { withTempHome } from "../config/home-env.test-harness.js";
import { withEnvAsync } from "../test-utils/env.js";
import { settleConfigFile } from "./config-settle.js";

async function withConfig(raw: string, run: (file: string) => Promise<void>) {
  await withTempHome("openclaw-settle-", async (home) => {
    const file = path.join(home, "copy", "openclaw.json");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, raw);
    await withEnvAsync({ OPENCLAW_CONFIG_PATH: file, SETTLE_TEST_BOT: undefined }, () => run(file));
  });
}
const json = async (file: string) => JSON.parse(await fs.readFile(file, "utf-8"));

describe("openclaw config settle", () => {
  it("turns on the plugin of a configured channel, and a second run changes nothing", async () => {
    await withConfig(
      JSON.stringify({ channels: { telegram: { botToken: "1:abc" } } }),
      async (file) => {
        expect((await settleConfigFile()).changes).toHaveLength(1);
        expect((await json(file)).plugins.entries.telegram.enabled).toBe(true);
        const settled = await fs.readFile(file, "utf-8");
        expect((await settleConfigFile()).changes).toEqual([]);
        expect(await fs.readFile(file, "utf-8")).toBe(settled);
      },
    );
  });

  it("moves an old setting to its new name", async () => {
    await withConfig(JSON.stringify({ gateway: { token: "t" } }), async (file) => {
      expect((await settleConfigFile()).changes.join()).toContain("gateway.auth.token");
      expect((await json(file)).gateway).toMatchObject({ auth: { token: "t" } });
    });
  });

  it("keeps a ${NAME} reference when the key is not there", async () => {
    await withConfig(
      JSON.stringify({ channels: { telegram: { botToken: "${SETTLE_TEST_BOT}" } } }),
      async (file) => {
        await settleConfigFile();
        const after = await json(file);
        expect(after.plugins.entries.telegram.enabled).toBe(true);
        expect(after.channels.telegram.botToken).toBe("${SETTLE_TEST_BOT}");
      },
    );
  });

  it("checks a field that must be an address, or must not be one, without its key", async () => {
    await withConfig(
      JSON.stringify({
        cron: { webhook: "${SETTLE_TEST_BOT}" },
        channels: { telegram: { botToken: "${SETTLE_TEST_BOT}" } },
      }),
      async (file) => {
        await settleConfigFile();
        const after = await json(file);
        expect(after.plugins.entries.telegram.enabled).toBe(true);
        expect(after.cron.webhook).toBe("${SETTLE_TEST_BOT}");
      },
    );
    await withConfig(
      JSON.stringify({ channels: { imessage: { remoteHost: "${SETTLE_TEST_BOT}" } } }),
      async (file) => {
        await settleConfigFile();
        expect((await json(file)).channels.imessage.remoteHost).toBe("${SETTLE_TEST_BOT}");
      },
    );
  });

  // Dashboard plan config-lock.md K15.
  it("config-lock-refuses-include, at any depth", async () => {
    const raw = JSON.stringify({ channels: { telegram: { $include: "./mine.json" } } });
    await withConfig(raw, async (file) => {
      await fs.writeFile(path.join(path.dirname(file), "mine.json"), "{}");
      await expect(settleConfigFile()).rejects.toThrow("$include");
      expect(await fs.readFile(file, "utf-8")).toBe(raw);
    });
  });

  it("refuses an invalid config and a missing file", async () => {
    await withConfig(JSON.stringify({ gateway: { port: "x" } }), async (file) => {
      await expect(settleConfigFile()).rejects.toThrow("Invalid config");
      await fs.rm(file);
      await expect(settleConfigFile()).rejects.toThrow("No readable config");
    });
  });
});
