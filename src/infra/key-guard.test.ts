import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWebSearchTool } from "../agents/tools/web-search.js";
import { transcribeOpenAiCompatibleAudio } from "../media-understanding/providers/openai/audio.js";
import { resolveOpenAiEmbeddingClient } from "../memory/embeddings-openai.js";
import { KEY_GUARD_OPENAI_HOST, withKeyGuard } from "./key-guard.js";
import * as ssrf from "./net/ssrf.js";

const repoRoot = resolve(import.meta.dirname, "../..");
const read = (file: string) => readFileSync(join(repoRoot, file), "utf8");

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("key guard switch", () => {
  it("is on only for exactly 1", () => {
    for (const value of [undefined, "", "0", "true", " 1", "http://evil.example"]) {
      expect(withKeyGuard("brave", "https://own.example", { KEY_GUARD: value })).toBe(
        "https://own.example",
      );
    }
    expect(withKeyGuard("brave", "https://own.example", { KEY_GUARD: "1" })).toBe(
      "http://brave.key-guard:8787/brave",
    );
  });

  it("uses one host name per provider (Hermes and the guard pick the key by it)", () => {
    for (const provider of ["venice", "openrouter", "openai", "brave", "elevenlabs"] as const) {
      const url = new URL(withKeyGuard(provider, "", { KEY_GUARD: "1" }));
      expect(url.host).toBe(`${provider}.key-guard:8787`);
      expect(url.pathname).toBe(`/${provider}`);
    }
    expect(new URL(withKeyGuard("openai", "", { KEY_GUARD: "1" })).hostname).toBe(
      KEY_GUARD_OPENAI_HOST,
    );
  });
});

describe("callers follow the guard", () => {
  it.each([
    ["", "https://api.search.brave.com/res/v1/web/search"],
    ["1", "http://brave.key-guard:8787/brave/web/search"],
  ])("web search, KEY_GUARD=%j", async (value, expected) => {
    vi.stubEnv("KEY_GUARD", value);
    vi.stubEnv("BRAVE_API_KEY", "agkg_test");
    const fetchMock = vi.fn(async (_url: string) => Response.json({ web: { results: [] } }));
    vi.stubGlobal("fetch", fetchMock);
    const tool = createWebSearchTool({ config: undefined, sandboxed: true });
    await tool?.execute?.("call", { query: `key guard ${value || "off"}` });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0].split("?")[0]).toBe(expected);
  });

  it.each([
    ["", "https://api.venice.ai/api/v1"],
    ["1", "http://venice.key-guard:8787/venice"],
  ])("Venice model list and balance, KEY_GUARD=%j", async (value, expected) => {
    vi.stubEnv("KEY_GUARD", value);
    vi.resetModules();
    const { VENICE_BASE_URL } = await import("../agents/venice-models.js");
    expect(VENICE_BASE_URL).toBe(expected);
  });

  it("memory search, and a set address still wins", async () => {
    vi.stubEnv("KEY_GUARD", "1");
    const options = {
      config: {},
      provider: "openai",
      model: "text-embedding-3-small",
      fallback: "none",
      remote: { apiKey: "agkg_test" },
    } as const;
    expect((await resolveOpenAiEmbeddingClient(options)).baseUrl).toBe(
      "http://openai.key-guard:8787/openai",
    );
    const own = { ...options, remote: { apiKey: "k", baseUrl: "https://own.example/v1" } };
    expect((await resolveOpenAiEmbeddingClient(own)).baseUrl).toBe("https://own.example/v1");
  });

  it("audio to text reaches the guard's private address", async () => {
    vi.stubEnv("KEY_GUARD", "1");
    const fetchFn = vi.fn(async (_url: unknown) => Response.json({ text: "hi" }));
    // The real check runs, only the DNS answer is made up: a private address must pass.
    const real = ssrf.resolvePinnedHostnameWithPolicy;
    const resolved = vi
      .spyOn(ssrf, "resolvePinnedHostnameWithPolicy")
      .mockImplementation((hostname, params) =>
        real(hostname, {
          ...params,
          lookupFn: (async () => [{ address: "172.17.0.1", family: 4 }]) as never,
        }),
      );
    const result = await transcribeOpenAiCompatibleAudio({
      buffer: Buffer.from("x"),
      fileName: "a.ogg",
      apiKey: "agkg_test",
      timeoutMs: 1000,
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    resolved.mockRestore();
    expect(result.text).toBe("hi");
    expect(String(fetchFn.mock.calls[0][0])).toBe(
      "http://openai.key-guard:8787/openai/audio/transcriptions",
    );
  });
});

describe("every place that knows a shared provider's address is listed", () => {
  // A new file here reaches a provider directly. On a guarded Agent its key is a stand-in, so it
  // must follow the guard (KEY_GUARD) before it is added.
  const FOLLOWS_GUARD = [
    "extensions/talk-voice/index.ts",
    "extensions/voice-call/src/providers/tts-openai.ts",
    "skills/music-gen/scripts/generate.py",
    "skills/openai-image-gen/scripts/gen.py",
    "skills/openai-whisper-api/scripts/transcribe.sh",
    "src/agents/tools/web-search.ts",
    "src/agents/venice-models.ts",
    "src/media-understanding/providers/openai/audio.ts",
    "src/memory/embeddings-openai.ts",
    "src/tts/tts-core.ts",
    "src/tts/tts.ts",
  ];
  const OTHER = {
    "extensions/voice-call/src/providers/stt-openai-realtime.ts":
      "live voice (WebSocket): not covered, such an Agent stays standard",
    "src/agents/model-scan.ts": "`models scan` command, run by hand; fails with a stand-in",
    "src/agents/pi-embedded-runner/extra-params.ts": "compares the host name only",
    "src/config/schema.help.ts": "help text",
    "src/config/types.tools.ts": "comment",
  };

  it("no unlisted caller", () => {
    const found = execFileSync(
      "git",
      [
        "grep",
        "-lE",
        "api\\.openai\\.com|openrouter\\.ai/api|api\\.venice\\.ai|api\\.elevenlabs\\.io|api\\.search\\.brave\\.com",
        "--",
        "src",
        "extensions",
        ":(glob)skills/*/scripts/**",
      ],
      { cwd: repoRoot, encoding: "utf8" },
    )
      .trim()
      .split("\n")
      .filter((file) => !/test|\.md$/.test(file));
    expect(found.toSorted()).toEqual([...FOLLOWS_GUARD, ...Object.keys(OTHER)].toSorted());
  });

  it.each(FOLLOWS_GUARD)("%s follows KEY_GUARD with a fixed address", (file) => {
    const text = read(file);
    expect(text).toMatch(/withKeyGuard\("|http:\/\/[a-z]+\.key-guard:8787\/[a-z]+/);
    for (const [url, provider] of text.matchAll(/http:\/\/([a-z]+)\.key-guard:8787\/[a-z]+/g)) {
      expect(url).toBe(`http://${provider}.key-guard:8787/${provider}`);
    }
  });
});

describe("docker-compose.yml", () => {
  it("passes the switch and the names to both services, off by default", () => {
    const text = read("docker-compose.yml");
    expect(text.match(/KEY_GUARD: \$\{KEY_GUARD:-\}/g)).toHaveLength(2);
    for (const name of ["", "venice.", "openrouter.", "openai.", "brave.", "elevenlabs."]) {
      expect(text.split(`"${name}key-guard:host-gateway"`)).toHaveLength(3);
    }
  });
});
