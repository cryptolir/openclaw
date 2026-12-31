import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveModelAuthLabel } from "./model-auth-label.js";

const SECRET = "sk-test-0123456789abcdefghijklmnopqrstuvwxyz";

describe("resolveModelAuthLabel", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("names the source of an env credential and none of its characters", () => {
    vi.stubEnv("OPENAI_API_KEY", SECRET);
    const label = resolveModelAuthLabel({ provider: "openai", cfg: {}, agentDir: "/nonexistent" });
    expect(label).toContain("api-key");
    expect(label).toContain("OPENAI_API_KEY");
    for (const piece of [SECRET.slice(0, 4), SECRET.slice(-4)]) {
      expect(label).not.toContain(piece);
    }
  });

  it("names models.json for a custom provider credential and none of its characters", () => {
    const label = resolveModelAuthLabel({
      provider: "acme",
      cfg: { models: { providers: { acme: { baseUrl: "http://x", apiKey: SECRET, models: [] } } } },
      agentDir: "/nonexistent",
    });
    expect(label).toBe("api-key (models.json)");
  });
});
