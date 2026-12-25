import "./reply.directive.directive-behavior.e2e-mocks.js";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { loadSessionStore } from "../config/sessions.js";
import { resolveChatSendCommandAuth } from "../gateway/chat-send-command-auth.js";
import {
  installDirectiveBehaviorE2EHooks,
  makeEmbeddedTextResult,
  replyTexts,
  runEmbeddedPiAgent,
  sessionStorePath,
  withTempHome,
} from "./reply.directive.directive-behavior.e2e-harness.js";
import { getReplyFromConfig } from "./reply.js";
import type { MsgContext } from "./templating.js";

const MODEL_ANSWER = "model answer";

function makeConfig(home: string): OpenClawConfig {
  return {
    agents: {
      defaults: {
        model: { primary: "anthropic/claude-opus-4-5" },
        workspace: path.join(home, "openclaw"),
        models: {
          "anthropic/claude-opus-4-5": {},
          "anthropic/claude-sonnet-4-1": {},
        },
      },
    },
    session: { store: sessionStorePath(home) },
  } as unknown as OpenClawConfig;
}

/** The message context `chat.send` builds for this session key and message. */
function chatSendContext(rawSessionKey: string, message: string): MsgContext {
  const sessionKey = `agent:main:${rawSessionKey}`;
  const auth = resolveChatSendCommandAuth({
    rawSessionKey,
    sessionKey,
    message,
    hasAttachments: false,
  });
  return {
    Body: message,
    BodyForAgent: message,
    BodyForCommands: message,
    RawBody: message,
    CommandBody: message,
    SessionKey: sessionKey,
    Provider: "webchat",
    Surface: "webchat",
    OriginatingChannel: "webchat",
    ChatType: "direct",
    CommandAuthorized: auth.commandAuthorized,
    CommandsDenied: auth.commandsDenied,
    SenderId: "relay",
    GatewayClientScopes: ["operator.admin"],
  };
}

/** Fields a chat command or an inline directive would write on the session. */
const DIRECTIVE_FIELDS = [
  "modelOverride",
  "providerOverride",
  "authProfileOverride",
  "thinkingLevel",
  "verboseLevel",
  "reasoningLevel",
  "elevatedLevel",
  "execHost",
  "execSecurity",
  "execAsk",
  "execNode",
  "queueMode",
] as const;

describe("chat commands from an end-user session, through the reply path", () => {
  installDirectiveBehaviorE2EHooks();

  // A message that is only a command gets no answer at all and no model run.
  // A command behind a prefix, or inside a sentence, goes to the model as a
  // normal message and changes nothing.
  const cases: Array<{ message: string; reachesModel: boolean }> = [
    { message: "/model status", reachesModel: false },
    { message: "/model list", reachesModel: false },
    { message: "/model anthropic/claude-sonnet-4-1@work", reachesModel: false },
    { message: "/new", reachesModel: false },
    { message: "/reset", reachesModel: false },
    { message: "/status", reachesModel: false },
    { message: "/think high", reachesModel: false },
    { message: "[x] /think high", reachesModel: true },
    { message: "[x] /reasoning on", reachesModel: true },
    { message: "[x] /verbose full", reachesModel: true },
    { message: "[x] /elevated full", reachesModel: true },
    { message: "[x] /exec host=gateway security=full ask=off", reachesModel: true },
    { message: "[x] /model anthropic/claude-sonnet-4-1", reachesModel: true },
    { message: "[x] /queue interrupt", reachesModel: true },
    { message: "Name: /exec ls", reachesModel: true },
    { message: "please /model anthropic/claude-sonnet-4-1 now", reachesModel: true },
  ];

  for (const sessionKey of ["anon:visitor1", "x:app:ns:user1:conv1", "grid:edge1"]) {
    for (const { message, reachesModel } of cases) {
      it(`applies nothing for "${message}" on ${sessionKey}`, async () => {
        await withTempHome(async (home) => {
          const cfg = makeConfig(home);
          const storeKey = `agent:main:${sessionKey}`;
          vi.mocked(runEmbeddedPiAgent).mockResolvedValue(makeEmbeddedTextResult(MODEL_ANSWER));

          // A first plain message creates the session.
          await getReplyFromConfig(chatSendContext(sessionKey, "hello"), {}, cfg);
          const before = loadSessionStore(sessionStorePath(home))[storeKey];
          expect(before?.sessionId).toBeTruthy();
          vi.mocked(runEmbeddedPiAgent).mockClear();

          const res = await getReplyFromConfig(chatSendContext(sessionKey, message), {}, cfg);

          const texts = replyTexts(res);
          if (reachesModel) {
            // The only reply is the model's: no command or directive answer.
            expect(texts).toHaveLength(1);
            expect(texts[0]).toContain(MODEL_ANSWER);
            // The model ran once, on the default model and settings. (The command
            // word is cut from the prompt; it is not applied.)
            expect(runEmbeddedPiAgent).toHaveBeenCalledTimes(1);
            const run = vi.mocked(runEmbeddedPiAgent).mock.calls[0]?.[0];
            expect(run?.execOverrides).toBeUndefined();
            expect(run?.provider).toBe("anthropic");
            expect(run?.model).toBe("claude-opus-4-5");
            expect(run?.thinkLevel).not.toBe("high");
            expect(run?.reasoningLevel ?? "off").toBe("off");
            expect(run?.verboseLevel ?? "off").toBe("off");
            expect(run?.bashElevated?.defaultLevel ?? "off").toBe("off");
          } else {
            expect(texts).toEqual([]);
            expect(runEmbeddedPiAgent).not.toHaveBeenCalled();
          }
          // Nothing was stored, and the session was not reset.
          const after = loadSessionStore(sessionStorePath(home))[storeKey];
          expect(after?.sessionId).toBe(before?.sessionId);
          for (const field of DIRECTIVE_FIELDS) {
            expect(after?.[field], field).toBeUndefined();
          }
        });
      });
    }
  }

  it("applies the relay's exact model switch to the end-user session", async () => {
    await withTempHome(async (home) => {
      const cfg = makeConfig(home);
      vi.mocked(runEmbeddedPiAgent).mockResolvedValue(makeEmbeddedTextResult(MODEL_ANSWER));

      const res = await getReplyFromConfig(
        chatSendContext("anon:visitor1", "/model anthropic/claude-sonnet-4-1"),
        {},
        cfg,
      );

      expect(replyTexts(res).join("\n")).toContain("Model set to anthropic/claude-sonnet-4-1");
      expect(runEmbeddedPiAgent).not.toHaveBeenCalled();
      const entry = loadSessionStore(sessionStorePath(home))["agent:main:anon:visitor1"];
      expect(entry?.modelOverride).toBe("claude-sonnet-4-1");
      expect(entry?.providerOverride).toBe("anthropic");

      // The next plain message of that session runs on the chosen model.
      await getReplyFromConfig(chatSendContext("anon:visitor1", "hello"), {}, cfg);
      const run = vi.mocked(runEmbeddedPiAgent).mock.calls[0]?.[0];
      expect(run?.provider).toBe("anthropic");
      expect(run?.model).toBe("claude-sonnet-4-1");
    });
  });

  it("uses no level from a message whose sender has no command rights", async () => {
    await withTempHome(async (home) => {
      const cfg = makeConfig(home);
      vi.mocked(runEmbeddedPiAgent).mockResolvedValue(makeEmbeddedTextResult(MODEL_ANSWER));

      for (const message of ["[x] /think high", "[x] /reasoning on", "[x] /verbose full"]) {
        vi.mocked(runEmbeddedPiAgent).mockClear();
        await getReplyFromConfig(
          {
            Body: message,
            From: "+1999",
            To: "+1222",
            Provider: "whatsapp",
            SenderE164: "+1999",
            CommandAuthorized: false,
          },
          {},
          cfg,
        );

        expect(runEmbeddedPiAgent, message).toHaveBeenCalledTimes(1);
        const run = vi.mocked(runEmbeddedPiAgent).mock.calls[0]?.[0];
        expect(run?.thinkLevel, message).not.toBe("high");
        expect(run?.reasoningLevel ?? "off", message).toBe("off");
        expect(run?.verboseLevel ?? "off", message).toBe("off");
      }
    });
  });

  it("still runs the same commands for an operator session", async () => {
    await withTempHome(async (home) => {
      const cfg = makeConfig(home);
      vi.mocked(runEmbeddedPiAgent).mockResolvedValue(makeEmbeddedTextResult(MODEL_ANSWER));

      const res = await getReplyFromConfig(chatSendContext("main", "/think high"), {}, cfg);

      expect(replyTexts(res)).not.toEqual([MODEL_ANSWER]);
      expect(runEmbeddedPiAgent).not.toHaveBeenCalled();
      const entry = loadSessionStore(sessionStorePath(home))["agent:main:main"];
      expect(entry?.thinkingLevel).toBe("high");
    });
  });
});
