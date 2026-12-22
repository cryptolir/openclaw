import {
  createReplyPrefixOptions,
  type OpenClawConfig,
  type ReplyPayload,
} from "openclaw/plugin-sdk";
import { downloadFile, MAX_FILE_BYTES, sendTyping } from "./router-api.js";
import { getWhatsAppCloudRuntime } from "./runtime.js";
import { deliverFile, deliverText, workspaceOf } from "./send.js";
import {
  CHANNEL_ID,
  isSenderAllowed,
  normalizePhone,
  type WhatsAppCloudAccount,
} from "./settings.js";
import type { CloudMessage } from "./webhook.js";

/** WhatsApp hides "typing…" after 25 seconds. */
const TYPING_EVERY_MS = 20_000;
const FAILED_REPLY = "Something went wrong here. Please send your message again.";
const FILE_TYPES = ["image", "video", "audio", "document", "sticker"] as const;

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (typeof v === "object" && v !== null ? (v as Json) : {});
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

export type MessageContent = {
  text: string;
  file?: { id: string; kind: string; name?: string };
};

/** What the person wrote or sent. Null = nothing to answer, such as a reaction. */
export function readContent(raw: Json): MessageContent | null {
  const type = str(raw.type);
  const part = obj(raw[type]);
  if ((FILE_TYPES as readonly string[]).includes(type)) {
    const id = str(part.id);
    const name = str(part.filename) || undefined;
    return id ? { text: str(part.caption), file: { id, kind: type, name } } : null;
  }
  switch (type) {
    case "text":
      return str(part.body) ? { text: str(part.body) } : null;
    case "button":
      return str(part.text) ? { text: str(part.text) } : null;
    case "interactive": {
      const title = str(obj(part.button_reply).title) || str(obj(part.list_reply).title);
      return title ? { text: title } : null;
    }
    case "location": {
      const place = [str(part.name), str(part.address)].filter(Boolean).join(", ");
      const at = `${Number(part.latitude)}, ${Number(part.longitude)}`;
      return { text: `[Location: ${place ? `${place} (${at})` : at}]` };
    }
    case "contacts": {
      const contacts = (Array.isArray(raw.contacts) ? raw.contacts : []).map((c) => {
        const phones = obj(c).phones;
        const numbers = (Array.isArray(phones) ? phones : []).map((p) => str(obj(p).phone));
        return [str(obj(obj(c).name).formatted_name), ...numbers].filter(Boolean).join(" ");
      });
      return { text: `[Contact: ${contacts.filter(Boolean).join("; ")}]` };
    }
    default:
      return null;
  }
}

export const contactPrompt = (contact: string): string | undefined =>
  contact
    ? `If someone asks for a human, or you can't help them, give them this contact: ${contact}`
    : undefined;

/**
 * Many people write to one number, so each one always gets a conversation of their own. OpenClaw's
 * default puts all direct chats in one, where people could read each other's messages back.
 */
export function withOwnSessions(cfg: OpenClawConfig): OpenClawConfig {
  const scope = cfg.session?.dmScope;
  return scope && scope !== "main"
    ? cfg
    : { ...cfg, session: { ...cfg.session, dmScope: "per-channel-peer" } };
}

/** OpenClaw's words to stop a running answer (src/auto-reply/reply/abort.ts). */
const isStop = (text: string): boolean =>
  /^(\/?stop|esc|abort|wait|exit|interrupt)$/i.test(text.trim());

/**
 * What anyone may do to their own conversation. This one answer opens every chat command, and others
 * restart the Agent, loosen its shell rules or write files (/restart, /exec, /export-session). The
 * Agent's operators get those through `commands.allowFrom["whatsapp-cloud"]`.
 */
export const isSafeCommand = (text: string): boolean =>
  isStop(text) || /^\/(new|reset)$/i.test(text.trim());

/** The Agent's operators on this channel, who may use every chat command. */
function isOperator(cfg: OpenClawConfig, sender: string): boolean {
  const list = cfg.commands?.allowFrom?.[CHANNEL_ID] ?? [];
  return list.some((entry) => String(entry).trim() === "*" || normalizePhone(entry) === sender);
}

/** A list of operators would otherwise take /new, /reset and /stop away from everyone else. */
const withSafeCommands = (cfg: OpenClawConfig): OpenClawConfig => ({
  ...cfg,
  commands: {
    ...cfg.commands,
    allowFrom: { ...cfg.commands?.allowFrom, [CHANNEL_ID]: ["*"] },
  },
});

export type InboundContext = {
  account: WhatsAppCloudAccount;
  /** Already masks phone numbers. */
  log: (line: string) => void;
  onOutbound: () => void;
};

type SavedFile = { path: string; contentType?: string };

/** Fetches the file, so the message is ready for the Agent. */
export async function prepareMessage(
  message: CloudMessage,
  ctx: InboundContext,
): Promise<{ text: string; file?: SavedFile } | null> {
  const content = readContent(message.raw);
  if (!content?.file) {
    return content && { text: content.text };
  }
  const { id, kind, name } = content.file;
  try {
    const { buffer, contentType } = await downloadFile(ctx.account, id);
    const saved = await getWhatsAppCloudRuntime().channel.media.saveMediaBuffer(
      buffer,
      contentType,
      "inbound",
      MAX_FILE_BYTES,
      name,
    );
    return {
      text: content.text || `<media:${kind}>`,
      file: { path: saved.path, contentType: saved.contentType },
    };
  } catch (err) {
    ctx.log(`file not fetched: ${String(err)}`);
    // The Agent should say so instead of staying silent.
    return {
      text: [content.text, `[The ${kind} could not be downloaded]`].filter(Boolean).join("\n"),
    };
  }
}

/** Hands one message to the Agent and sends its answer back. */
export async function answerMessage(
  message: CloudMessage,
  prepared: { text: string; file?: SavedFile },
  { account, log, onOutbound }: InboundContext,
  /** The person said stop after this message. */
  isStopped: () => boolean,
): Promise<void> {
  const core = getWhatsAppCloudRuntime();
  // Read for each message: a new model or prompt setting doesn't restart the channel.
  const loaded = core.config.loadConfig();
  const safeCommand = isSafeCommand(prepared.text);
  const cfg = safeCommand ? withSafeCommands(loaded) : loaded;
  const { sender } = message;
  const address = `${CHANNEL_ID}:${sender}`;
  const route = core.channel.routing.resolveAgentRoute({
    cfg: withOwnSessions(cfg),
    channel: CHANNEL_ID,
    accountId: account.accountId,
    peer: { kind: "direct", id: sender },
  });
  const storePath = core.channel.session.resolveStorePath(cfg.session?.store, {
    agentId: route.agentId,
  });
  const label = message.senderName ?? `+${sender}`;
  const body = core.channel.reply.formatAgentEnvelope({
    channel: "WhatsApp",
    from: label,
    timestamp: message.timestampMs,
    previousTimestamp: core.channel.session.readSessionUpdatedAt({
      storePath,
      sessionKey: route.sessionKey,
    }),
    envelope: core.channel.reply.resolveEnvelopeFormatOptions(cfg),
    body: prepared.text,
  });
  const ctxPayload = core.channel.reply.finalizeInboundContext({
    Body: body,
    BodyForAgent: prepared.text,
    RawBody: prepared.text,
    CommandBody: prepared.text,
    From: address,
    To: address,
    SessionKey: route.sessionKey,
    AccountId: route.accountId,
    ChatType: "direct",
    ConversationLabel: label,
    SenderName: message.senderName,
    SenderId: sender,
    SenderE164: `+${sender}`,
    CommandAuthorized: safeCommand || isOperator(loaded, sender),
    GroupSystemPrompt: contactPrompt(account.humanContact),
    Provider: CHANNEL_ID,
    Surface: CHANNEL_ID,
    MessageSid: message.id,
    ReplyToId: str(obj(message.raw.context).id) || undefined,
    MediaPath: prepared.file?.path,
    MediaType: prepared.file?.contentType,
    MediaUrl: prepared.file?.path,
    Timestamp: message.timestampMs,
    OriginatingChannel: CHANNEL_ID,
    OriginatingTo: address,
  });
  await core.channel.session.recordInboundSession({
    storePath,
    sessionKey: ctxPayload.SessionKey ?? route.sessionKey,
    ctx: ctxPayload,
    onRecordError: (err) => log(`session not recorded: ${String(err)}`),
  });

  const workspace = workspaceOf(cfg, route.agentId);
  const typing = () => void sendTyping(account, message.id).catch(() => undefined);
  typing();
  const typingTimer = setInterval(typing, TYPING_EVERY_MS);
  const { onModelSelected, ...prefixOptions } = createReplyPrefixOptions({
    cfg,
    agentId: route.agentId,
    channel: CHANNEL_ID,
    accountId: account.accountId,
  });
  try {
    await core.channel.reply.dispatchReplyWithBufferedBlockDispatcher({
      ctx: ctxPayload,
      cfg,
      dispatcherOptions: {
        ...prefixOptions,
        deliver: async (payload) => {
          if (isStopped()) {
            return;
          }
          await deliverReply(payload, { account, to: sender, workspace, log });
          onOutbound();
        },
        onError: (err, info) => log(`${info.kind} reply not sent: ${String(err)}`),
      },
      // WhatsApp gets whole answers only, never parts of one.
      replyOptions: { onModelSelected, disableBlockStreaming: true },
    });
  } finally {
    clearInterval(typingTimer);
  }
}

async function deliverReply(
  payload: ReplyPayload,
  {
    account,
    to,
    workspace,
    log,
  }: { account: WhatsAppCloudAccount; to: string; workspace: string; log: (line: string) => void },
): Promise<void> {
  const text = payload.text ?? "";
  const files = payload.mediaUrls?.length
    ? payload.mediaUrls
    : payload.mediaUrl
      ? [payload.mediaUrl]
      : [];
  if (files.length === 0) {
    await deliverText(account, to, text);
    return;
  }
  for (const [i, file] of files.entries()) {
    const words = i === 0 ? text : "";
    let rest: string;
    try {
      ({ rest } = await deliverFile(account, to, file, words, { workspace }));
    } catch (err) {
      log(`file not sent: ${String(err)}`);
      rest = `${words}\n\n(A file could not be sent.)`.trim();
    }
    await deliverText(account, to, rest);
  }
}

/**
 * Takes messages from the webhook. One person's messages go one after the other, as on Telegram: two at
 * once could swap places or start two conversations. Only a stop goes straight through.
 */
export function createInbox(ctx: InboundContext): (message: CloudMessage) => void {
  const waiting = new Map<string, Promise<void>>();
  /** How often each person said stop. OpenClaw stops only what it has already been given. */
  const stops = new Map<string, number>();
  const handle = async (message: CloudMessage, stopsBefore: number): Promise<void> => {
    const isStopped = () => (stops.get(message.sender) ?? 0) !== stopsBefore;
    try {
      const prepared = isStopped() ? null : await prepareMessage(message, ctx);
      if (prepared && !isStopped()) {
        await answerMessage(message, prepared, ctx, isStopped);
      }
    } catch (err) {
      ctx.log(`message not answered: ${String(err)}`);
      // The router already has its 200 and won't send it again.
      if (!isStopped()) {
        await deliverText(ctx.account, message.sender, FAILED_REPLY).catch(() => undefined);
      }
    }
  };
  return (message) => {
    if (!isSenderAllowed(ctx.account, message.sender)) {
      ctx.log("message dropped: sender is not on this Agent's list");
      return;
    }
    const stopsBefore = stops.get(message.sender) ?? 0;
    if (isStop(readContent(message.raw)?.text ?? "")) {
      stops.set(message.sender, stopsBefore + 1);
      void handle(message, stopsBefore + 1);
      return;
    }
    const next = (waiting.get(message.sender) ?? Promise.resolve()).then(() =>
      handle(message, stopsBefore),
    );
    waiting.set(message.sender, next);
    void next.then(() => {
      if (waiting.get(message.sender) === next) {
        waiting.delete(message.sender);
      }
    });
  };
}
