import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigLockedError, isConfigLocked } from "./config-lock.js";
import { withTempHome } from "./home-env.test-harness.js";
import { createConfigIO } from "./io.js";

const stats = (dir: { uid: number; mode: number }, fileUid: number) => ({
  statSync: ((p: string) =>
    p.endsWith("openclaw.json")
      ? { uid: fileUid, mode: 0o100640 }
      : { uid: dir.uid, mode: 0o040000 | dir.mode }) as unknown as typeof fsSync.statSync,
});
const file = "/state/openclaw.json";

describe("isConfigLocked", () => {
  it("is locked when root owns the file and a sticky folder", () => {
    expect(isConfigLocked(file, { fs: stats({ uid: 0, mode: 0o1775 }, 0), uid: 1000 })).toBe(true);
  });

  it.each([
    ["our own folder and file", { uid: 1000, mode: 0o755 }, 1000, 1000],
    [
      "a root file in our own folder, which we may still replace",
      { uid: 1000, mode: 0o755 },
      0,
      1000,
    ],
    ["a root folder without the sticky bit", { uid: 0, mode: 0o775 }, 0, 1000],
    ["our own file in a sticky folder", { uid: 0, mode: 0o1775 }, 1000, 1000],
    ["root itself", { uid: 0, mode: 0o1775 }, 0, 0],
  ])("is not locked for %s", (_name, dir, fileUid, uid) => {
    expect(isConfigLocked(file, { fs: stats(dir, fileUid), uid })).toBe(false);
  });
});

// Dashboard plan config-lock.md K10.
describe("config-write-refused-when-locked", () => {
  it("fails with a clear message and leaves no temp file or backup", async () => {
    await withTempHome("openclaw-config-lock-", async (home) => {
      const dir = path.join(home, ".openclaw");
      const configPath = path.join(dir, "openclaw.json");
      await fs.mkdir(dir, { recursive: true });
      const before = JSON.stringify({ gateway: { auth: { token: "secret-token" } } });
      await fs.writeFile(configPath, before);
      const lockedFs = {
        ...fsSync,
        statSync: ((p: string, ...rest: []) => {
          const st = fsSync.statSync(p, ...rest);
          const other = (process.geteuid?.() ?? 0) + 1;
          return p === dir || p === configPath
            ? Object.assign(Object.create(st), { uid: other, mode: st.mode | 0o1000 })
            : st;
        }) as typeof fsSync.statSync,
      };
      const uid = process.geteuid;
      process.geteuid = () => (uid?.() ?? 0) || 1000;
      try {
        const io = createConfigIO({
          env: {},
          homedir: () => home,
          fs: lockedFs,
          logger: { warn: () => {}, error: () => {} },
        });
        await expect(io.writeConfigFile({ gateway: { port: 1 } })).rejects.toThrow(
          ConfigLockedError,
        );
      } finally {
        process.geteuid = uid;
      }
      expect(await fs.readFile(configPath, "utf-8")).toBe(before);
      expect((await fs.readdir(dir)).filter((n) => n !== "openclaw.json" && n !== "logs")).toEqual(
        [],
      );
    });
  });

  it("removes the temp file when both rename and copy are refused", async () => {
    await withTempHome("openclaw-config-lock-", async (home) => {
      const dir = path.join(home, ".openclaw");
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, "openclaw.json"), "{}");
      const refuse = (code: string) => async () => {
        throw Object.assign(new Error(code), { code });
      };
      const io = createConfigIO({
        env: {},
        homedir: () => home,
        fs: {
          ...fsSync,
          promises: { ...fsSync.promises, rename: refuse("EPERM"), copyFile: refuse("EACCES") },
        } as unknown as typeof fsSync,
        logger: { warn: () => {}, error: () => {} },
      });
      await expect(io.writeConfigFile({ gateway: { port: 1 } })).rejects.toThrow("EACCES");
      expect((await fs.readdir(dir)).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    });
  });
});
