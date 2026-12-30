import { execSync, spawn } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { killProcessTree as killNow } from "../agents/shell-utils.js";
import { killProcessTree } from "./kill-tree.js";

const realKill = process.kill.bind(process);
const alive = (pid: number) => {
  try {
    return realKill(pid, 0);
  } catch {
    return false;
  }
};
const gone = (pids: number[]) =>
  vi.waitFor(() => expect(pids.filter(alive)).toEqual([]), { timeout: 5000 });

/** Runs a script in a group of its own. It prints `count` process numbers. */
async function family(script: string, count: number) {
  const parent = spawn("sh", ["-c", script], {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  let out = "";
  parent.stdout.on("data", (d) => (out += String(d)));
  await vi.waitFor(() => expect(out.trim().split("\n").filter(Boolean)).toHaveLength(count), 5000);
  return [parent.pid!, ...out.trim().split("\n").map(Number)];
}

function refuseGroups() {
  vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (pid < 0) {
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    }
    return realKill(pid, signal);
  });
}

describe.runIf(process.platform === "linux")(
  "a signal to a group is refused, as in OpenShell",
  () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it.each([
      ["with a grace time", (pid: number) => killProcessTree(pid, { graceMs: 300 })],
      ["at once", (pid: number) => killNow(pid)],
    ])("stops the children one by one, %s", async (_name, kill) => {
      // One of them ignores SIGTERM.
      const pids = await family(
        `sleep 60 & echo $!; sh -c 'trap "" TERM; echo $$; while :; do sleep 0.2; done' & wait`,
        2,
      );
      refuseGroups();
      expect(pids.every(alive)).toBe(true);
      kill(pids[0]);
      await gone(pids);
    });

    it("stops a child whose own parent already ended", async () => {
      const pids = await family("(sleep 60 & echo $!); sleep 60", 1);
      refuseGroups();
      killProcessTree(pids[0], { graceMs: 100 });
      await gone(pids);
    });

    it("stops what is left when the main process is gone", async () => {
      const pids = await family("sleep 60 & echo $!; exit 0", 1);
      await gone([pids[0]]);
      refuseGroups();
      killNow(pids[0]);
      await gone(pids);
    });

    it("stops what was started during the grace time", async () => {
      const pids = await family(
        `trap 'sleep 61 & wait' TERM; echo $$; while :; do sleep 0.1; done`,
        1,
      );
      refuseGroups();
      killProcessTree(pids[0], { graceMs: 1000 });
      const late = await vi.waitFor(() => {
        const found = Number(execSync(`pgrep -g ${pids[0]} -f '^sleep 61'`).toString().trim());
        expect(found).toBeGreaterThan(0);
        return found;
      }, 900);
      await gone([pids[0], late]);
    });
  },
);
