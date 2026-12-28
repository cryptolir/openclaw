import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const dockerfilePath = join(repoRoot, "Dockerfile");

describe("Dockerfile", () => {
  it("installs optional browser dependencies after pnpm install", async () => {
    const dockerfile = await readFile(dockerfilePath, "utf8");
    const installIndex = dockerfile.indexOf("RUN pnpm install --frozen-lockfile");
    const browserArgIndex = dockerfile.indexOf("ARG OPENCLAW_INSTALL_BROWSER");

    expect(installIndex).toBeGreaterThan(-1);
    expect(browserArgIndex).toBeGreaterThan(-1);
    expect(browserArgIndex).toBeGreaterThan(installIndex);
    expect(dockerfile).toContain(
      "node /app/node_modules/playwright-core/cli.js install --with-deps chromium",
    );
    expect(dockerfile).toContain("apt-get install -y --no-install-recommends xvfb");
  });

  it("sets the owner of /app where files are written, never in a later step", async () => {
    const dockerfile = await readFile(dockerfilePath, "utf8");
    const steps = dockerfile
      .replace(/^\s*#.*$/gm, "")
      .replace(/\\\n/g, " ")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);

    for (const copy of steps.filter((step) => step.startsWith("COPY "))) {
      expect(copy).toContain("--chown=node:node ");
    }
    for (const command of ["pnpm install", "pnpm build", "pnpm ui:build"]) {
      const step = steps.find((line) => line.startsWith(`RUN ${command}`));
      expect(step, command).toContain("chown");
    }
    // A step that only changes the owner stores every file a second time.
    expect(steps.filter((step) => /^RUN\s+chown\b/.test(step))).toEqual([]);
    expect(steps).toContain("USER node");
  });
});
