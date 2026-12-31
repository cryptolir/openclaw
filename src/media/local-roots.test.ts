import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { resolvePreferredOpenClawTmpDir } from "../infra/tmp-openclaw-dir.js";
import { loadWebMedia } from "../web/media.js";
import { getAgentScopedMediaLocalRoots, getDefaultMediaLocalRoots } from "./local-roots.js";

describe("media local roots", () => {
  let stateDir = "";
  let ownedTmpFile = "";

  beforeEach(async () => {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-roots-state-"));
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  });

  afterEach(async () => {
    await fs.rm(stateDir, { recursive: true, force: true });
    if (ownedTmpFile) {
      await fs.rm(path.dirname(ownedTmpFile), { recursive: true, force: true });
      ownedTmpFile = "";
    }
  });

  it("lists the owned temp folder and no agents folder", () => {
    const roots = getDefaultMediaLocalRoots();
    expect(roots).toContain(resolvePreferredOpenClawTmpDir());
    expect(roots).toContain(path.join(stateDir, "media"));
    expect(roots).not.toContain(path.join(stateDir, "agents"));
    expect(roots).not.toContain(os.tmpdir());
    expect(roots.some((root) => path.resolve(root) === path.resolve(os.tmpdir()))).toBe(false);
  });

  it("adds the agent workspace for agent-scoped roots", () => {
    const workspace = path.join(stateDir, "agents", "main", "workspace");
    const cfg = {
      agents: { list: [{ id: "main", workspace }] },
    } as OpenClawConfig;
    const roots = getAgentScopedMediaLocalRoots(cfg, "main");
    expect(roots).toContain(workspace);
    expect(roots).not.toContain(path.join(stateDir, "agents"));
  });

  it("refuses a file under the agents folder", async () => {
    const sessionFile = path.join(stateDir, "agents", "main", "sessions", "s1.jsonl");
    await fs.mkdir(path.dirname(sessionFile), { recursive: true });
    await fs.writeFile(sessionFile, '{"role":"user"}\n');
    await expect(
      loadWebMedia(sessionFile, { localRoots: getDefaultMediaLocalRoots() }),
    ).rejects.toThrow(/not under an allowed directory/);
    await expect(
      loadWebMedia(sessionFile, {
        localRoots: getAgentScopedMediaLocalRoots({} as OpenClawConfig, "main"),
      }),
    ).rejects.toThrow(/not under an allowed directory/);
  });

  it("refuses a file directly in the system temp dir", async () => {
    await expect(
      loadWebMedia(path.join(stateDir, "note.txt"), { localRoots: getDefaultMediaLocalRoots() }),
    ).rejects.toThrow(/not under an allowed directory/);
  });

  it("allows a file under the owned temp folder and under media", async () => {
    const tmpRoot = resolvePreferredOpenClawTmpDir();
    await fs.mkdir(tmpRoot, { recursive: true, mode: 0o700 });
    const dir = await fs.mkdtemp(path.join(tmpRoot, "roots-test-"));
    ownedTmpFile = path.join(dir, "note.txt");
    await fs.writeFile(ownedTmpFile, "hello");
    const fromTmp = await loadWebMedia(ownedTmpFile, { localRoots: getDefaultMediaLocalRoots() });
    expect(fromTmp.buffer.toString()).toBe("hello");

    const mediaFile = path.join(stateDir, "media", "note.txt");
    await fs.mkdir(path.dirname(mediaFile), { recursive: true });
    await fs.writeFile(mediaFile, "hello");
    const fromMedia = await loadWebMedia(mediaFile, { localRoots: getDefaultMediaLocalRoots() });
    expect(fromMedia.buffer.toString()).toBe("hello");
  });
});
