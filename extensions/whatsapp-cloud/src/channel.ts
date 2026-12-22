import {
  DEFAULT_ACCOUNT_ID,
  type ChannelDock,
  type ChannelPlugin,
  type OpenClawConfig,
} from "openclaw/plugin-sdk";
import { createInbox } from "./inbound.js";
import { getWhatsAppCloudRuntime } from "./runtime.js";
import { deliverFile, deliverText, TEXT_LIMIT, workspaceFromRoots } from "./send.js";
import {
  CHANNEL_ID,
  maskPhones,
  normalizePhone,
  resolveWhatsAppCloudAccount,
  whatsappCloudConfigSchema,
  type WhatsAppCloudAccount,
} from "./settings.js";
import { setWebhookTarget } from "./webhook.js";

const normalizeAllowFrom = ({ allowFrom }: { allowFrom: Array<string | number> }): string[] =>
  allowFrom
    .map((entry) => (String(entry).trim() === "*" ? "*" : normalizePhone(entry)))
    .filter((entry): entry is string => entry !== null);

const capabilities = { chatTypes: ["direct" as const], media: true, blockStreaming: false };

export const whatsappCloudDock: ChannelDock = {
  id: CHANNEL_ID,
  capabilities,
  outbound: { textChunkLimit: TEXT_LIMIT },
  config: {
    // Always open here: OpenClaw makes everyone on a channel's list an owner when no owner is named.
    // Who may write is checked in inbound.ts, and by the router before that.
    resolveAllowFrom: () => ["*"],
    formatAllowFrom: normalizeAllowFrom,
  },
};

/** The account and the phone number to send to, or an error that names what is wrong. */
function resolveSend(
  cfg: OpenClawConfig,
  to: string,
): { account: WhatsAppCloudAccount; to: string } {
  const account = resolveWhatsAppCloudAccount(cfg);
  if (!account.enabled || account.problems.length > 0) {
    throw new Error("WhatsApp is not connected on this Agent");
  }
  const phone = normalizePhone(to);
  if (!phone) {
    throw new Error("WhatsApp needs a phone number with its country code");
  }
  return { account, to: phone };
}

export const whatsappCloudPlugin: ChannelPlugin<WhatsAppCloudAccount> = {
  id: CHANNEL_ID,
  meta: {
    id: CHANNEL_ID,
    label: "WhatsApp Cloud",
    selectionLabel: "WhatsApp Cloud (AgentGlob router)",
    docsPath: "/channels/whatsapp-cloud",
    blurb: "official WhatsApp numbers through the AgentGlob router.",
    order: 85,
  },
  capabilities,
  reload: { configPrefixes: [`channels.${CHANNEL_ID}`] },
  configSchema: whatsappCloudConfigSchema,
  config: {
    listAccountIds: () => [DEFAULT_ACCOUNT_ID],
    resolveAccount: (cfg) => resolveWhatsAppCloudAccount(cfg),
    defaultAccountId: () => DEFAULT_ACCOUNT_ID,
    isConfigured: (account) => account.problems.length === 0,
    unconfiguredReason: (account) => `missing or unusable: ${account.problems.join(", ")}`,
    describeAccount: (account) => ({
      accountId: account.accountId,
      enabled: account.enabled,
      configured: account.problems.length === 0,
    }),
    resolveAllowFrom: ({ cfg }) => {
      const account = resolveWhatsAppCloudAccount(cfg);
      return account.dmPolicy === "open" ? ["*"] : account.allowFrom;
    },
    formatAllowFrom: normalizeAllowFrom,
  },
  messaging: {
    normalizeTarget: (raw) => normalizePhone(raw) ?? undefined,
    targetResolver: {
      looksLikeId: (raw) => normalizePhone(raw) !== null,
      hint: "<phone number with country code>",
    },
  },
  outbound: {
    deliveryMode: "direct",
    // deliverText splits long text itself.
    chunker: null,
    textChunkLimit: TEXT_LIMIT,
    sendText: async ({ cfg, to, text, replyToId }) => {
      const send = resolveSend(cfg, to);
      const messageId = await deliverText(send.account, send.to, text, replyToId ?? undefined);
      return { channel: CHANNEL_ID, messageId };
    },
    sendMedia: async ({ cfg, to, text, mediaUrl, mediaLocalRoots, replyToId }) => {
      const send = resolveSend(cfg, to);
      const replyTo = replyToId ?? undefined;
      if (!mediaUrl) {
        const messageId = await deliverText(send.account, send.to, text, replyTo);
        return { channel: CHANNEL_ID, messageId };
      }
      const workspace = workspaceFromRoots(cfg, mediaLocalRoots);
      const sent = await deliverFile(send.account, send.to, mediaUrl, text, { workspace, replyTo });
      // The file is out. An error now would make OpenClaw send it again.
      await deliverText(send.account, send.to, sent.rest).catch((err) =>
        getWhatsAppCloudRuntime()
          .logging.getChildLogger({ channel: CHANNEL_ID })
          .warn(maskPhones(`text after a file not sent: ${String(err)}`)),
      );
      return { channel: CHANNEL_ID, messageId: sent.messageId };
    },
  },
  status: {
    defaultRuntime: {
      accountId: DEFAULT_ACCOUNT_ID,
      running: false,
      lastStartAt: null,
      lastStopAt: null,
      lastError: null,
    },
    buildAccountSnapshot: ({ account, runtime }) => ({
      accountId: account.accountId,
      enabled: account.enabled,
      configured: account.problems.length === 0,
      running: runtime?.running ?? false,
      lastStartAt: runtime?.lastStartAt ?? null,
      lastStopAt: runtime?.lastStopAt ?? null,
      lastError: runtime?.lastError ?? null,
      lastInboundAt: runtime?.lastInboundAt ?? null,
      lastOutboundAt: runtime?.lastOutboundAt ?? null,
      mode: "webhook",
    }),
  },
  gateway: {
    startAccount: async (ctx) => {
      const { account, accountId, abortSignal } = ctx;
      const log = (line: string) => ctx.log?.info(maskPhones(line));
      const inbox = createInbox({
        account,
        log,
        onOutbound: () => ctx.setStatus({ accountId, lastOutboundAt: Date.now() }),
      });
      const stop = setWebhookTarget({
        account,
        log,
        onMessage: (message) => {
          ctx.setStatus({ accountId, lastInboundAt: Date.now() });
          inbox(message);
        },
      });
      log("waiting for messages from the router");
      // The gateway starts a channel again when this returns, so it waits until it is stopped.
      await new Promise<void>((resolve) => {
        if (abortSignal.aborted) {
          resolve();
        }
        abortSignal.addEventListener("abort", () => resolve(), { once: true });
      });
      stop();
    },
  },
};
