import os from "node:os";
import path from "node:path";
import type { ChannelGatewayContext, OpenClawConfig, PluginRuntime } from "openclaw/plugin-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { whatsappCloudDock, whatsappCloudPlugin } from "./channel.js";
import { createInbox, isSafeCommand, readContent, withOwnSessions } from "./inbound.js";
import { setWhatsAppCloudRuntime } from "./runtime.js";
import {
  deliverFile,
  fromWorkspace,
  toWhatsAppText,
  workspaceFromRoots,
  workspaceOf,
} from "./send.js";
import type { WhatsAppCloudAccount } from "./settings.js";
import {
  accountWith,
  configWith,
  readAll,
  SENDER,
  textMessage,
  withServer,
} from "./test-helpers.js";
import type { CloudMessage } from "./webhook.js";

const dispatch = vi.fn();
const loadConfig = vi.fn<() => OpenClawConfig>();
const loadWebMedia = vi.fn(
  async (source: string, _max: number, _opts: { localRoots: string[] }): Promise<unknown> => {
    throw new Error(`no such file ${source}`);
  },
);
const resolveAgentRoute = vi.fn((_params: { cfg: { session?: { dmScope?: string } } }) => ({
  agentId: "main",
  accountId: "default",
  sessionKey: "key",
}));

beforeEach(() => {
  dispatch.mockReset().mockResolvedValue(undefined);
  resolveAgentRoute.mockClear();
  loadConfig.mockReset().mockReturnValue(configWith());
  setWhatsAppCloudRuntime({
    config: { loadConfig },
    state: { resolveStateDir: () => "/state" },
    media: { loadWebMedia },
    channel: {
      text: {
        convertMarkdownTables: (text: string) => text,
        chunkMarkdownText: (text: string) => [text],
      },
      routing: { resolveAgentRoute },
      session: {
        resolveStorePath: () => "/nowhere",
        readSessionUpdatedAt: () => undefined,
        recordInboundSession: async () => {},
      },
      reply: {
        resolveEnvelopeFormatOptions: () => ({}),
        formatAgentEnvelope: ({ body }: { body: string }) => body,
        finalizeInboundContext: (ctx: unknown) => ctx,
        dispatchReplyWithBufferedBlockDispatcher: dispatch,
      },
      media: { saveMediaBuffer: async () => ({ path: "/media/a.jpg", contentType: "image/jpeg" }) },
    },
  } as unknown as PluginRuntime);
});

const message = (id: string, over: Record<string, unknown> = {}): CloudMessage => ({
  id,
  sender: SENDER,
  timestampMs: Date.now(),
  raw: textMessage(id, over),
});

const quietRouter = (fn: (routerBase: string) => Promise<void>) =>
  withServer((_req, res) => void setTimeout(() => res.end("{}"), 20), fn);

describe("createInbox", () => {
  it("hands the Agent the text, the sender and the human contact", async () => {
    await quietRouter(async (routerBase) => {
      const inbox = createInbox({
        account: accountWith({ routerBase }),
        log: vi.fn(),
        onOutbound: vi.fn(),
      });
      inbox(message("wamid.a"));
      await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
    });
    const { ctx, replyOptions } = dispatch.mock.calls[0]?.[0] ?? {};
    expect(ctx).toMatchObject({
      BodyForAgent: "hi",
      SenderId: SENDER,
      ChatType: "direct",
      OriginatingTo: `whatsapp-cloud:${SENDER}`,
    });
    expect(ctx.GroupSystemPrompt).toContain("this contact: Dana, dana@example.com");
    expect(replyOptions.disableBlockStreaming).toBe(true);
    expect(resolveAgentRoute.mock.calls[0]?.[0].cfg.session?.dmScope).toBe("per-channel-peer");
  });

  it("drops a sender who is not on the list, without their number in the log", async () => {
    const log = vi.fn();
    const inbox = createInbox({
      account: accountWith({ allowFrom: [] }),
      log,
      onOutbound: vi.fn(),
    });
    inbox(message("wamid.b"));
    await new Promise((r) => setTimeout(r, 20));
    expect(dispatch).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]?.[0]).not.toContain(SENDER);
  });

  it("keeps the order when a file is slow, and still tells the Agent when it can't be fetched", async () => {
    await quietRouter(async (routerBase) => {
      const inbox = createInbox({
        account: accountWith({ routerBase }),
        log: vi.fn(),
        onOutbound: vi.fn(),
      });
      inbox(message("wamid.c", { type: "image", image: { id: "888", caption: "look" } }));
      inbox(message("wamid.d"));
      await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(2));
    });
    const texts = dispatch.mock.calls.map((c) => c[0].ctx.BodyForAgent);
    expect(texts).toEqual(["look\n[The image could not be downloaded]", "hi"]);
  });

  it("finishes one message before the next, but lets a stop through, which drops what waits", async () => {
    let finish = () => {};
    dispatch.mockReturnValueOnce(new Promise<void>((resolve) => (finish = resolve)));
    await quietRouter(async (routerBase) => {
      const inbox = createInbox({
        account: accountWith({ routerBase }),
        log: vi.fn(),
        onOutbound: vi.fn(),
      });
      inbox(message("wamid.e"));
      const texts = () => dispatch.mock.calls.map((c) => c[0].ctx.BodyForAgent);
      await vi.waitFor(() => expect(texts()).toEqual(["hi"]));
      inbox(message("wamid.f", { text: { body: "waiting" } }));
      inbox(message("wamid.f2", { text: { body: "/stop" } }));
      inbox(message("wamid.f3", { text: { body: "after" } }));
      await vi.waitFor(() => expect(texts()).toEqual(["hi", "/stop"]));
      finish();
      await vi.waitFor(() => expect(texts()).toEqual(["hi", "/stop", "after"]));
    });
  });
});

describe("stop", () => {
  it("holds back the answer of a message that was still being prepared", async () => {
    const sent: string[] = [];
    await withServer(
      (req, res) =>
        void readAll(req).then((body) => {
          sent.push(JSON.parse(body.toString()).text?.body ?? "");
          res.end("{}");
        }),
      async (routerBase) => {
        const account = accountWith({ routerBase });
        const inbox = createInbox({ account, log: vi.fn(), onOutbound: vi.fn() });
        let answer = async () => {};
        dispatch.mockImplementationOnce(
          ({ dispatcherOptions }) =>
            new Promise<void>((resolve) => {
              answer = async () => {
                await dispatcherOptions.deliver({ text: "late answer" });
                resolve();
              };
            }),
        );
        dispatch.mockImplementationOnce(async ({ dispatcherOptions }) => {
          await dispatcherOptions.deliver({ text: "stopped" });
        });
        inbox(message("wamid.s1"));
        await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
        inbox(message("wamid.s2", { text: { body: "stop" } }));
        await vi.waitFor(() => expect(sent).toContain("stopped"));
        await answer();
        await new Promise((r) => setTimeout(r, 30));
      },
    );
    expect(sent).not.toContain("late answer");
  });
});

describe("operators", () => {
  it("get every command, and don't take the basic ones from others", async () => {
    const list = (sender: string) => ({ commands: { allowFrom: { "whatsapp-cloud": [sender] } } });
    const run = async (body: string, operator: string) => {
      dispatch.mockClear();
      loadConfig.mockReturnValue({ ...configWith(), ...list(operator) });
      await quietRouter(async (routerBase) => {
        const account = accountWith({ routerBase });
        createInbox({ account, log: vi.fn(), onOutbound: vi.fn() })(
          message("wamid.o", { text: { body } }),
        );
        await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
      });
      const { ctx, cfg } = dispatch.mock.calls[0]?.[0] ?? {};
      return [ctx.CommandAuthorized, cfg.commands.allowFrom["whatsapp-cloud"]];
    };
    expect(await run("/verbose on", `+${SENDER}`)).toEqual([true, [`+${SENDER}`]]);
    expect(await run("/verbose on", "+15550000009")).toEqual([false, ["+15550000009"]]);
    expect(await run("/new", "+15550000009")).toEqual([true, ["*"]]);
  });
});

describe("when something fails", () => {
  const sentTexts = async (id: string) => {
    const texts: string[] = [];
    const log = vi.fn();
    await withServer(
      (req, res) =>
        void readAll(req).then((body) => {
          const text = JSON.parse(body.toString()).text?.body;
          if (text) {
            texts.push(text);
          }
          res.end("{}");
        }),
      async (routerBase) => {
        createInbox({ account: accountWith({ routerBase }), log, onOutbound: vi.fn() })(
          message(id),
        );
        await vi.waitFor(() => expect(texts).toHaveLength(1));
      },
    );
    return { texts, log };
  };

  it("tells the person when the Agent could not answer", async () => {
    dispatch.mockRejectedValue(new Error("boom"));
    expect((await sentTexts("wamid.g")).texts[0]).toContain("Please send your message again");
  });

  it("still sends the words when the file can't be sent", async () => {
    dispatch.mockImplementation(async ({ dispatcherOptions }) => {
      await dispatcherOptions.deliver({ text: "here", mediaUrl: "./a.pdf" });
    });
    const { texts, log } = await sentTexts("wamid.h");
    expect(texts).toEqual(["here\n\n(A file could not be sent.)"]);
    expect(log.mock.calls[0]?.[0]).toContain("/state/workspace/a.pdf");
  });
});

describe("a voice answer", () => {
  it("goes out before its text, and the text only once when the file fails", async () => {
    for (const status of [200, 500]) {
      loadWebMedia.mockResolvedValueOnce({
        buffer: Buffer.from("x"),
        contentType: "audio/ogg",
        fileName: "a.ogg",
      });
      const sent: string[] = [];
      await withServer(
        (req, res) =>
          void readAll(req).then((body) => {
            const upload = req.url?.endsWith("/media");
            const type = upload ? "" : JSON.parse(body.toString()).type;
            if (type) {
              sent.push(type);
            }
            res.statusCode = type === "audio" ? status : 200;
            res.end('{"id":"777"}');
          }),
        async (routerBase) => {
          dispatch.mockImplementationOnce(async ({ dispatcherOptions }) => {
            await dispatcherOptions.deliver({ text: "words", mediaUrl: "/tmp/a.ogg" });
          });
          const account = accountWith({ routerBase });
          createInbox({ account, log: vi.fn(), onOutbound: vi.fn() })(message(`wamid.v${status}`));
          await vi.waitFor(() => expect(sent).toHaveLength(2));
          await new Promise((r) => setTimeout(r, 30));
        },
      );
      expect(sent).toEqual(["audio", "text"]);
    }
  });
});

describe("fromWorkspace", () => {
  it.each([
    ["./a.pdf", "/ws/a.pdf"],
    ["MEDIA: out/a.pdf", "/ws/out/a.pdf"],
    ["/tmp/a.pdf", "/tmp/a.pdf"],
    ["https://example.com/a.pdf", "https://example.com/a.pdf"],
    ["file:///tmp/a.pdf", "file:///tmp/a.pdf"],
  ])("reads %s as %s", (source, want) => {
    expect(fromWorkspace(source, "/ws")).toBe(want);
  });
});

describe("readContent", () => {
  it.each([
    [{ type: "button", button: { text: "Yes" } }, "Yes"],
    [{ type: "interactive", interactive: { list_reply: { title: "Two" } } }, "Two"],
    [{ type: "location", location: { latitude: 1.5, longitude: 2 } }, "[Location: 1.5, 2]"],
    [
      {
        type: "contacts",
        contacts: [{ name: { formatted_name: "Dana" }, phones: [{ phone: "+1 555" }] }],
      },
      "[Contact: Dana +1 555]",
    ],
  ])("reads %j", (raw, text) => {
    expect(readContent(raw)?.text).toBe(text);
  });

  it("leaves reactions and system lines alone", () => {
    expect(readContent({ type: "reaction", reaction: { emoji: "👍" } })).toBeNull();
    expect(readContent({ type: "system", system: { body: "changed number" } })).toBeNull();
  });
});

describe("safety", () => {
  it("opens only /new, /reset and /stop to people who write", () => {
    for (const text of ["/new", " /reset", "/STOP", "stop"]) {
      expect(isSafeCommand(text)).toBe(true);
    }
    const others = ["/restart", "/exec security=full", "/export-session /x", "/new /restart", "hi"];
    for (const text of others) {
      expect(isSafeCommand(text)).toBe(false);
    }
  });

  it("never offers keys, conversations, other people's files or logs", async () => {
    loadWebMedia.mockClear();
    const send = (file: string) =>
      deliverFile(accountWith(), SENDER, file, "", { workspace: "/state/workspace" });
    await expect(send("/state/agents/main/agent/auth-profiles.json")).rejects.toThrow();
    expect(loadWebMedia.mock.calls[0]?.[2].localRoots).toEqual([
      "/state/workspace",
      os.tmpdir(),
      "/state/media/outbound",
      "/state/media/browser",
    ]);
    const log = path.join(os.tmpdir(), "openclaw", "openclaw.log");
    await expect(send(log)).rejects.toThrow("can't be sent");
    for (const other of [
      `file://${log}`,
      `MEDIA: MEDIA:${log}`,
      `~/${path.relative(os.homedir(), log)}`,
    ]) {
      await expect(send(other)).rejects.toThrow("can't be sent");
    }
    const download = path.join(os.tmpdir(), "openclaw", "downloads", "a.pdf");
    await expect(send(download)).rejects.toThrow("no such file");
  });

  it("finds the same workspace as OpenClaw", () => {
    expect(workspaceOf({})).toBe("/state/workspace");
    expect(workspaceOf({ agents: { defaults: { workspace: "/ws" } } })).toBe("/ws");
    const list = [{ id: "a", default: true }, { id: "b" }, { id: "c", workspace: "/c" }];
    expect(["a", "b", "c"].map((id) => workspaceOf({ agents: { list } }, id))).toEqual([
      "/state/workspace",
      "/state/workspace-b",
      "/c",
    ]);
    const cfg = { agents: { list } };
    expect(workspaceFromRoots(cfg, ["/tmp", "/state/agents", "/c"])).toBe("/c");
    expect(workspaceFromRoots(cfg, ["/tmp", "/state/agents"])).toBe("/state/workspace");
  });

  it("never puts everyone in one conversation", () => {
    expect(withOwnSessions({}).session?.dmScope).toBe("per-channel-peer");
    expect(withOwnSessions({ session: { dmScope: "main" } }).session?.dmScope).toBe(
      "per-channel-peer",
    );
    expect(withOwnSessions({ session: { dmScope: "per-peer" } }).session?.dmScope).toBe("per-peer");
  });

  it("gives nobody owner rights for being on the list", () => {
    expect(whatsappCloudDock.config?.resolveAllowFrom?.({ cfg: configWith() })).toEqual(["*"]);
  });

  it("refuses to send without a connection or to something that is no phone number", async () => {
    const send = whatsappCloudPlugin.outbound?.sendText;
    await expect(send?.({ cfg: {}, to: SENDER, text: "x" })).rejects.toThrow("not connected");
    await expect(send?.({ cfg: configWith(), to: "dana", text: "x" })).rejects.toThrow(
      "phone number",
    );
  });

  it("runs until it is stopped, or the gateway would start it again and again", async () => {
    const abort = new AbortController();
    let done = false;
    const running = whatsappCloudPlugin.gateway
      ?.startAccount?.({
        accountId: "default",
        account: accountWith(),
        abortSignal: abort.signal,
        setStatus: vi.fn(),
      } as unknown as ChannelGatewayContext<WhatsAppCloudAccount>)
      .then(() => {
        done = true;
      });
    await new Promise((r) => setTimeout(r, 20));
    expect(done).toBe(false);
    abort.abort();
    await running;
    expect(done).toBe(true);
  });
});

describe("toWhatsAppText", () => {
  it("uses WhatsApp's marks and leaves code alone", () => {
    expect(toWhatsAppText("# Title\n**bold** ~~old~~ `**code**`")).toBe(
      "*Title*\n*bold* ~old~ `**code**`",
    );
    expect(toWhatsAppText("## **Done**")).toBe("*Done*");
  });
});
