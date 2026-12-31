import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MANIFEST_KEY } from "../compat/legacy-names.js";
import { resolveBundledHooksDir } from "./bundled-dir.js";
import { loadHookEntriesFromDir, loadWorkspaceHookEntries } from "./workspace.js";

describe("hooks workspace", () => {
  it("ignores package.json hook paths that traverse outside package directory", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-hooks-workspace-"));
    const hooksRoot = path.join(root, "hooks");
    fs.mkdirSync(hooksRoot, { recursive: true });

    const pkgDir = path.join(hooksRoot, "pkg");
    fs.mkdirSync(pkgDir, { recursive: true });

    const outsideHookDir = path.join(root, "outside");
    fs.mkdirSync(outsideHookDir, { recursive: true });
    fs.writeFileSync(path.join(outsideHookDir, "HOOK.md"), "---\nname: outside\n---\n");
    fs.writeFileSync(path.join(outsideHookDir, "handler.js"), "export default async () => {};\n");

    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify(
        {
          name: "pkg",
          [MANIFEST_KEY]: {
            hooks: ["../outside"],
          },
        },
        null,
        2,
      ),
    );

    const entries = loadHookEntriesFromDir({ dir: hooksRoot, source: "openclaw-workspace" });
    expect(entries.some((e) => e.hook.name === "outside")).toBe(false);
  });

  it("accepts package.json hook paths within package directory", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-hooks-workspace-ok-"));
    const hooksRoot = path.join(root, "hooks");
    fs.mkdirSync(hooksRoot, { recursive: true });

    const pkgDir = path.join(hooksRoot, "pkg");
    const nested = path.join(pkgDir, "nested");
    fs.mkdirSync(nested, { recursive: true });

    fs.writeFileSync(path.join(nested, "HOOK.md"), "---\nname: nested\n---\n");
    fs.writeFileSync(path.join(nested, "handler.js"), "export default async () => {};\n");

    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify(
        {
          name: "pkg",
          [MANIFEST_KEY]: {
            hooks: ["./nested"],
          },
        },
        null,
        2,
      ),
    );

    const entries = loadHookEntriesFromDir({ dir: hooksRoot, source: "openclaw-workspace" });
    expect(entries.some((e) => e.hook.name === "nested")).toBe(true);
  });

  it("ignores package.json hook paths that escape via symlink", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-hooks-workspace-link-"));
    const hooksRoot = path.join(root, "hooks");
    fs.mkdirSync(hooksRoot, { recursive: true });

    const pkgDir = path.join(hooksRoot, "pkg");
    const outsideDir = path.join(root, "outside");
    const linkedDir = path.join(pkgDir, "linked");
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, "HOOK.md"), "---\nname: outside\n---\n");
    fs.writeFileSync(path.join(outsideDir, "handler.js"), "export default async () => {};\n");
    try {
      fs.symlinkSync(outsideDir, linkedDir, process.platform === "win32" ? "junction" : "dir");
    } catch {
      return;
    }

    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify(
        {
          name: "pkg",
          [MANIFEST_KEY]: {
            hooks: ["./linked"],
          },
        },
        null,
        2,
      ),
    );

    const entries = loadHookEntriesFromDir({ dir: hooksRoot, source: "openclaw-workspace" });
    expect(entries.some((e) => e.hook.name === "outside")).toBe(false);
  });

  // Dashboard plan config-lock.md §4: the same rule as for plugins (K11).
  it.runIf(typeof process.getuid === "function")(
    "config-lock-hook-root-only: a hook of the Agent's user is not loaded and takes no real one's name",
    () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-hooks-lock-"));
      const make = (dir: string, name: string) => {
        const hookDir = path.join(dir, name);
        fs.mkdirSync(hookDir, { recursive: true });
        fs.writeFileSync(path.join(hookDir, "HOOK.md"), `---\nname: ${name}\n---\n`);
        fs.writeFileSync(path.join(hookDir, "handler.js"), "export default async () => {};\n");
        return hookDir;
      };
      const workspaceDir = path.join(root, "workspace");
      const bundledHooksDir = path.join(root, "bundled");
      const managedHooksDir = path.join(root, "managed");
      const extraDir = path.join(root, "extra");
      make(bundledHooksDir, "real");
      const planted = [
        make(path.join(workspaceDir, "hooks"), "real"),
        make(managedHooksDir, "managed"),
        make(extraDir, "extra"),
      ];
      const load = () =>
        loadWorkspaceHookEntries(workspaceDir, {
          bundledHooksDir,
          managedHooksDir,
          config: { hooks: { internal: { load: { extraDirs: [extraDir] } } } },
        });
      vi.stubEnv("OPENCLAW_CONFIG_LOCK", "");
      try {
        expect(load()).toHaveLength(3);
        vi.stubEnv("OPENCLAW_CONFIG_LOCK", "1");
        if (process.getuid?.() === 0) {
          expect(load()).toHaveLength(3);
          // One file of the Agent's is enough.
          planted.forEach((dir) => fs.chownSync(path.join(dir, "handler.js"), 1000, 1000));
        }
        expect(load().map((e) => [e.hook.name, e.hook.source])).toEqual([
          ["real", "openclaw-bundled"],
        ]);
        vi.stubEnv("OPENCLAW_BUNDLED_HOOKS_DIR", extraDir);
        expect(resolveBundledHooksDir()).not.toBe(extraDir);
      } finally {
        vi.unstubAllEnvs();
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
