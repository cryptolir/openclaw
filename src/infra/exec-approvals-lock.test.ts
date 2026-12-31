import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isConfigLockedError } from "../config/config-lock.js";
import { withTempHome } from "../config/home-env.test-harness.js";
import {
  addAllowlistEntry,
  recordAllowlistUse,
  resolveExecApprovals,
  resolveExecApprovalsPath,
  saveExecApprovals,
} from "./exec-approvals.js";

// Dashboard plan config-lock.md K12. The lock is an owner and a sticky folder; here the process claims
// another user, so a save that is not skipped would really change the file and fail the test.
describe("exec-approvals-read-only-still-runs", () => {
  afterEach(() => vi.restoreAllMocks());

  const file = {
    version: 1 as const,
    socket: { path: "/tmp/x.sock", token: "tok" },
    defaults: { security: "deny" as const },
    agents: {
      main: { security: "allowlist" as const, allowlist: [{ id: "a", pattern: "/x/run" }] },
    },
  };

  async function withLocked(fn: (filePath: string) => void) {
    await withTempHome("openclaw-approvals-lock-", async () => {
      const filePath = resolveExecApprovalsPath();
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, JSON.stringify(file));
      fs.chmodSync(path.dirname(filePath), 0o1775);
      const mine = process.geteuid?.() ?? 0;
      vi.spyOn(process, "geteuid").mockReturnValue(mine + 1);
      fn(filePath);
    });
  }

  it.runIf(typeof process.geteuid === "function")(
    "reads the list and skips its own saves",
    async () => {
      await withLocked((filePath) => {
        const before = fs.readFileSync(filePath, "utf8");
        const resolved = resolveExecApprovals("main");
        expect(resolved.agent.security).toBe("allowlist");
        expect(resolved.token).toBe("tok");
        expect(() =>
          recordAllowlistUse(resolved.file, "main", resolved.allowlist[0], "/x/run go", "/x/run"),
        ).not.toThrow();
        expect(() => addAllowlistEntry(resolved.file, "main", "/x/other")).not.toThrow();
        expect(fs.readFileSync(filePath, "utf8")).toBe(before);
      });
    },
  );

  it.runIf(typeof process.geteuid === "function")("refuses a change someone asks for", async () => {
    await withLocked((filePath) => {
      const before = fs.readFileSync(filePath, "utf8");
      let error: unknown;
      try {
        saveExecApprovals({ version: 1, agents: {} });
      } catch (err) {
        error = err;
      }
      expect(isConfigLockedError(error)).toBe(true);
      expect(fs.readFileSync(filePath, "utf8")).toBe(before);
    });
  });
});
