import { readFileSync } from "node:fs";
import { streamSimple, type Model } from "@mariozechner/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { installKeyGuardWatch, watchKeyGuard } from "./key-guard-watch.js";

const CHAT = "http://openai.key-guard:8787/openai/chat/completions";
const ASK = "http://venice.key-guard:8787/venice/models";
const down = async (call: Promise<Response>) => {
  const r = await call;
  expect([r.status, r.headers.get("x-should-retry")]).toEqual([424, "false"]);
  expect((await r.json()).error.message).toBe("the key guard on this server does not answer");
};
const TIMES = { first: 40, every: 20, limit: 20, downAfter: 45 };

/** `chat` and `guard`: ms until the answer, null = never. Both hang up when told to. */
function server(s: { chat: number | null; guard: number | null; status?: number }) {
  const calls: string[] = [];
  const impl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push(url);
    const ms = url === ASK ? s.guard : s.chat;
    return new Promise<Response>((resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      if (ms !== null) {
        setTimeout(
          () => resolve(new Response("x", { status: url === ASK ? (s.status ?? 401) : 200 })),
          ms,
        );
      }
    });
  });
  return { calls, s, fetch: watchKeyGuard(impl as unknown as typeof fetch, TIMES) };
}

describe("watchKeyGuard", () => {
  it("leaves every other address alone, its signal included", async () => {
    const impl = vi.fn(async () => new Response("x"));
    const init = { signal: new AbortController().signal };
    await watchKeyGuard(impl as unknown as typeof fetch)("https://api.telegram.org/x", init);
    expect(impl.mock.calls).toEqual([["https://api.telegram.org/x", init]]);
  });

  it("a slow model is not cut off while the guard answers", async () => {
    const t = server({ chat: 300, guard: 1 });
    expect((await t.fetch(CHAT)).status).toBe(200);
    expect(t.calls.filter((c) => c === ASK).length).toBeGreaterThan(2);
  });

  it("a quick answer asks the guard nothing", async () => {
    const t = server({ chat: 1, guard: 1 });
    await t.fetch(CHAT);
    await new Promise((r) => setTimeout(r, 80));
    expect(t.calls).toEqual([CHAT]);
  });

  it.each([
    ["no answer", { guard: null }],
    ["a 502 from what stands before it", { guard: 1, status: 502 }],
  ])(
    "gives up when the guard is down: %s; the next try is quick, and a guard that is back is used",
    async (_n, g) => {
      const t = server({ chat: null, ...g });
      await down(t.fetch(CHAT));
      const asked = t.calls.filter((c) => c === ASK).length;
      expect(asked).toBeGreaterThan(1);
      await down(t.fetch(new Request(CHAT)));
      expect(t.calls.filter((c) => c === ASK)).toHaveLength(asked + 1);
      Object.assign(t.s, { chat: 1, guard: 1, status: 401 });
      expect((await t.fetch(CHAT)).status).toBe(200);
    },
  );

  it("the model client asks once, and does not try again", async () => {
    const t = server({ chat: null, guard: null });
    vi.stubGlobal("fetch", t.fetch);
    try {
      const model = {
        id: "m",
        name: "m",
        api: "openai-completions",
        provider: "openai",
        baseUrl: "http://openai.key-guard:8787/openai",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1000,
        maxTokens: 100,
      } as Model<"openai-completions">;
      const messages = [{ role: "user" as const, content: "hi", timestamp: 0 }];
      const answer = await streamSimple(model, { messages }, { apiKey: "k" }).result();
      expect(answer.errorMessage).toBe("424 the key guard on this server does not answer");
    } finally {
      vi.unstubAllGlobals();
    }
    expect(t.calls.filter((c) => c === CHAT)).toHaveLength(1);
  });

  it("the caller's own stop still works", async () => {
    const t = server({ chat: null, guard: 1 });
    const stop = new AbortController();
    const call = t.fetch(CHAT, { signal: stop.signal });
    stop.abort(new Error("stopped by the person"));
    await expect(call).rejects.toThrow("stopped by the person");
  });

  it("a caller that gives up by itself does not hide that the guard is down", async () => {
    const t = server({ chat: null, guard: null });
    const short = () => t.fetch(CHAT, { signal: AbortSignal.timeout(50) });
    await expect(short()).rejects.toThrow("timeout");
    await new Promise((r) => setTimeout(r, 30));
    await down(short());
  });

  it("a planned restart of the guard (refuses new calls, ends the running ones) costs no answer", async () => {
    const t = server({ chat: 200, guard: 1, status: 502 });
    const calls = [t.fetch(CHAT), t.fetch(CHAT)];
    setTimeout(() => (t.s.status = 401), 70);
    for (const r of await Promise.all(calls)) {
      expect(r.status).toBe(200);
    }
  });

  it("many calls together count as one question", async () => {
    const t = server({ chat: 90, guard: null });
    const all = await Promise.allSettled([1, 2, 3, 4].map(() => t.fetch(CHAT)));
    expect(t.calls.filter((c) => c === ASK).length).toBeLessThanOrEqual(2);
    expect(all).toHaveLength(4);
  });

  // The server starts dist/index.js, the command line openclaw.mjs (entry.ts, then run-main.ts).
  it("is called on both ways into the program", () => {
    for (const file of ["../index.ts", "../cli/run-main.ts"]) {
      expect(readFileSync(new URL(file, import.meta.url), "utf8")).toMatch(
        /normalizeEnv\(\);\n\s*installKeyGuardWatch\(\);/,
      );
    }
  });

  it("is put in only inside OpenShell and behind the guard", () => {
    const before = globalThis.fetch;
    try {
      installKeyGuardWatch({});
      installKeyGuardWatch({ KEY_GUARD: "true" });
      installKeyGuardWatch({ KEY_GUARD: "1" });
      installKeyGuardWatch({ OPENSHELL_SANDBOX: "1" });
      expect(globalThis.fetch).toBe(before);
      installKeyGuardWatch({ KEY_GUARD: "1", OPENSHELL_SANDBOX: "1" });
      const watched = globalThis.fetch;
      expect(watched).not.toBe(before);
      installKeyGuardWatch({ KEY_GUARD: "1", OPENSHELL_SANDBOX: "1" });
      expect(globalThis.fetch).toBe(watched);
    } finally {
      globalThis.fetch = before;
    }
  });
});
