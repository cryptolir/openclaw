import { describe, expect, it, vi } from "vitest";

const loadSessionStoreMock = vi.fn();
const updateSessionStoreMock = vi.fn();

vi.mock("../config/sessions.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/sessions.js")>();
  return {
    ...actual,
    loadSessionStore: (storePath: string) => loadSessionStoreMock(storePath),
    updateSessionStore: async (
      storePath: string,
      mutator: (store: Record<string, unknown>) => Promise<void> | void,
    ) => {
      const store = loadSessionStoreMock(storePath) as Record<string, unknown>;
      await mutator(store);
      updateSessionStoreMock(storePath, store);
      return store;
    },
    resolveStorePath: (_store: string | undefined, opts?: { agentId?: string }) =>
      opts?.agentId === "support" ? "/tmp/support/sessions.json" : "/tmp/main/sessions.json",
  };
});

vi.mock("../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/config.js")>();
  return {
    ...actual,
    loadConfig: () => ({
      session: { mainKey: "main", scope: "per-sender" },
      agents: {
        defaults: {
          model: { primary: "anthropic/claude-opus-4-5" },
          models: {},
        },
      },
    }),
  };
});

vi.mock("../agents/model-catalog.js", () => ({
  loadModelCatalog: async () => [
    {
      provider: "anthropic",
      id: "claude-opus-4-5",
      name: "Opus",
      contextWindow: 200000,
    },
    {
      provider: "anthropic",
      id: "claude-sonnet-4-5",
      name: "Sonnet",
      contextWindow: 200000,
    },
  ],
}));

vi.mock("../agents/auth-profiles.js", () => ({
  ensureAuthProfileStore: () => ({ profiles: {} }),
  resolveAuthProfileDisplayLabel: () => undefined,
  resolveAuthProfileOrder: () => [],
}));

vi.mock("../agents/model-auth.js", () => ({
  resolveEnvApiKey: () => null,
  getCustomProviderApiKey: () => null,
  resolveModelAuthMode: () => "api-key",
}));

vi.mock("../infra/provider-usage.js", () => ({
  resolveUsageProviderId: () => undefined,
  loadProviderUsageSummary: async () => ({
    updatedAt: Date.now(),
    providers: [],
  }),
  formatUsageSummaryLine: () => null,
}));

import "./test-helpers/fast-core-tools.js";
import { createOpenClawTools } from "./openclaw-tools.js";

function resetSessionStore(store: Record<string, unknown>) {
  loadSessionStoreMock.mockReset();
  updateSessionStoreMock.mockReset();
  loadSessionStoreMock.mockReturnValue(store);
}

function getSessionStatusTool(agentSessionKey = "main") {
  const tool = createOpenClawTools({ agentSessionKey }).find(
    (candidate) => candidate.name === "session_status",
  );
  expect(tool).toBeDefined();
  if (!tool) {
    throw new Error("missing session_status tool");
  }
  return tool;
}

describe("session_status tool", () => {
  it("returns a status card for the current session", async () => {
    resetSessionStore({
      main: {
        sessionId: "s1",
        updatedAt: 10,
      },
    });

    const tool = getSessionStatusTool();

    const result = await tool.execute("call1", {});
    const details = result.details as { ok?: boolean; statusText?: string };
    expect(details.ok).toBe(true);
    expect(details.statusText).toContain("OpenClaw");
    expect(details.statusText).toContain("🧠 Model:");
    expect(details.statusText).not.toContain("OAuth/token status");
  });

  it("errors for unknown session keys", async () => {
    resetSessionStore({
      main: { sessionId: "s1", updatedAt: 10 },
    });

    const tool = getSessionStatusTool();

    await expect(tool.execute("call2", { sessionKey: "nope" })).rejects.toThrow(
      "Unknown sessionId",
    );
    expect(updateSessionStoreMock).not.toHaveBeenCalled();
  });

  it("resolves sessionId inputs", async () => {
    const sessionId = "sess-main";
    resetSessionStore({
      "agent:main:main": {
        sessionId,
        updatedAt: 10,
      },
    });

    const tool = getSessionStatusTool();

    const result = await tool.execute("call3", { sessionKey: sessionId });
    const details = result.details as { ok?: boolean; sessionKey?: string };
    expect(details.ok).toBe(true);
    expect(details.sessionKey).toBe("agent:main:main");
  });

  it("uses non-standard session keys without sessionId resolution", async () => {
    resetSessionStore({
      "temp:slug-generator": {
        sessionId: "sess-temp",
        updatedAt: 10,
      },
    });

    const tool = getSessionStatusTool();

    const result = await tool.execute("call4", { sessionKey: "temp:slug-generator" });
    const details = result.details as { ok?: boolean; sessionKey?: string };
    expect(details.ok).toBe(true);
    expect(details.sessionKey).toBe("temp:slug-generator");
  });

  it("blocks cross-agent session_status without agent-to-agent access", async () => {
    resetSessionStore({
      "agent:other:main": {
        sessionId: "s2",
        updatedAt: 10,
      },
    });

    const tool = getSessionStatusTool("agent:main:main");

    await expect(tool.execute("call5", { sessionKey: "agent:other:main" })).rejects.toThrow(
      "Agent-to-agent status is disabled",
    );
  });

  it("scopes bare session keys to the requester agent", async () => {
    loadSessionStoreMock.mockReset();
    updateSessionStoreMock.mockReset();
    const stores = new Map<string, Record<string, unknown>>([
      [
        "/tmp/main/sessions.json",
        {
          "agent:main:main": { sessionId: "s-main", updatedAt: 10 },
        },
      ],
      [
        "/tmp/support/sessions.json",
        {
          main: { sessionId: "s-support", updatedAt: 20 },
        },
      ],
    ]);
    loadSessionStoreMock.mockImplementation((storePath: string) => {
      return stores.get(storePath) ?? {};
    });
    updateSessionStoreMock.mockImplementation(
      (_storePath: string, store: Record<string, unknown>) => {
        // Keep map in sync for resolveSessionEntry fallbacks if needed.
        if (_storePath) {
          stores.set(_storePath, store);
        }
      },
    );

    const tool = getSessionStatusTool("agent:support:main");

    const result = await tool.execute("call6", { sessionKey: "main" });
    const details = result.details as { ok?: boolean; sessionKey?: string };
    expect(details.ok).toBe(true);
    expect(details.sessionKey).toBe("main");
  });

  it("lets an end-user chat session read only its own status", async () => {
    resetSessionStore({
      "agent:main:anon:visitor1": { sessionId: "s-visitor1", updatedAt: 10 },
      "agent:main:anon:visitor2": { sessionId: "s-visitor2", updatedAt: 20 },
      "agent:main:app:ns:user1:conv1": { sessionId: "s-app1", updatedAt: 30 },
      "agent:main:main": { sessionId: "s-main", updatedAt: 40 },
    });

    for (const caller of ["agent:main:anon:visitor1", "agent:main:app:ns:user1:conv1"]) {
      const tool = getSessionStatusTool(caller);
      const own = await tool.execute("call-own", {});
      expect((own.details as { ok?: boolean; sessionKey?: string }).sessionKey).toBe(caller);
      const ownNamed = await tool.execute("call-own-named", { sessionKey: caller });
      expect((ownNamed.details as { sessionKey?: string }).sessionKey).toBe(caller);
      const ownBare = await tool.execute("call-own-bare", {
        sessionKey: caller.replace("agent:main:", ""),
      });
      expect((ownBare.details as { sessionKey?: string }).sessionKey).toBe(caller);

      for (const other of [
        "agent:main:anon:visitor2",
        "anon:visitor2",
        "agent:main:main",
        "main",
        "s-visitor2",
        "no-such-session",
      ]) {
        // Another session's key is ignored: the answer is for the caller's own session.
        const result = await tool.execute("call-other", { sessionKey: other });
        expect((result.details as { sessionKey?: string }).sessionKey, other).toBe(caller);
        expect(JSON.stringify(result), other).not.toContain("s-visitor2");
        expect(JSON.stringify(result), other).not.toContain("s-main");
      }
    }
  });

  it("does not let an end-user chat session set a model", async () => {
    resetSessionStore({
      "agent:main:anon:visitor1": { sessionId: "s-visitor1", updatedAt: 10 },
    });
    const tool = getSessionStatusTool("agent:main:anon:visitor1");
    for (const model of ["anthropic/claude-sonnet-4-5", "default"]) {
      await expect(tool.execute("call-model", { model })).rejects.toThrow(
        "The model cannot be changed from this session.",
      );
    }
    expect(updateSessionStoreMock).not.toHaveBeenCalled();
  });

  it("still lets an operator session name another session and set a model", async () => {
    resetSessionStore({
      "agent:main:main": { sessionId: "s-main", updatedAt: 10 },
      "agent:main:anon:visitor1": { sessionId: "s-visitor1", updatedAt: 20 },
    });
    const tool = getSessionStatusTool("agent:main:main");
    const other = await tool.execute("call-other", { sessionKey: "agent:main:anon:visitor1" });
    expect((other.details as { sessionKey?: string }).sessionKey).toBe("agent:main:anon:visitor1");
    await tool.execute("call-model", { model: "anthropic/claude-sonnet-4-5" });
    expect(updateSessionStoreMock).toHaveBeenCalled();
  });

  it("resets per-session model override via model=default", async () => {
    resetSessionStore({
      main: {
        sessionId: "s1",
        updatedAt: 10,
        providerOverride: "anthropic",
        modelOverride: "claude-sonnet-4-5",
        authProfileOverride: "p1",
      },
    });

    const tool = getSessionStatusTool();

    await tool.execute("call3", { model: "default" });
    expect(updateSessionStoreMock).toHaveBeenCalled();
    const [, savedStore] = updateSessionStoreMock.mock.calls.at(-1) as [
      string,
      Record<string, unknown>,
    ];
    const saved = savedStore.main as Record<string, unknown>;
    expect(saved.providerOverride).toBeUndefined();
    expect(saved.modelOverride).toBeUndefined();
    expect(saved.authProfileOverride).toBeUndefined();
  });
});
