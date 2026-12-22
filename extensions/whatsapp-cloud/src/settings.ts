import type { OpenClawConfig } from "openclaw/plugin-sdk";

export const CHANNEL_ID = "whatsapp-cloud";
/** Not under /api/channels/: those paths need the gateway token, which the router doesn't have. */
export const WEBHOOK_PATH = "/whatsapp-cloud/webhook";

/** `channels.whatsapp-cloud` in openclaw.json. */
export type WhatsAppCloudConfig = {
  enabled?: boolean;
  /** The number's id at Meta. Messages for any other number are refused. */
  phoneNumberId?: string;
  /** The router's runtime address, e.g. https://<dashboard>/api/runtime/whatsapp. */
  routerBase?: string;
  /** Works at the router only, never at Meta. */
  sendKey?: string;
  /** What the router signs forwarded messages with. */
  forwardSecret?: string;
  /** Answers the dashboard's check that this Agent is the connected one. */
  verifyToken?: string;
  /** How a person can be reached, told to the model in WhatsApp chats only. */
  humanContact?: string;
  /** "open" = the router alone checks who may write. Default "allowlist": only `allowFrom`. */
  dmPolicy?: "allowlist" | "open";
  /** Phone numbers that may write under "allowlist". */
  allowFrom?: Array<string | number>;
};

export type WhatsAppCloudAccount = {
  accountId: string;
  enabled: boolean;
  phoneNumberId: string;
  routerBase: string;
  sendKey: string;
  forwardSecret: string;
  verifyToken: string;
  humanContact: string;
  dmPolicy: "allowlist" | "open";
  allowFrom: string[];
  /** Setting names that are missing or unusable. Empty = ready. Never holds a value. */
  problems: string[];
};

/** Hand-written: a plugin copied into an Agent has no node_modules, so no zod. */
export const whatsappCloudConfigSchema = {
  schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      enabled: { type: "boolean" },
      phoneNumberId: { type: "string" },
      routerBase: { type: "string" },
      sendKey: { type: "string" },
      forwardSecret: { type: "string" },
      verifyToken: { type: "string" },
      humanContact: { type: "string" },
      dmPolicy: { type: "string", enum: ["allowlist", "open"] },
      allowFrom: { type: "array", items: { type: ["string", "number"] } },
    },
  },
  uiHints: {
    sendKey: { label: "Send key", sensitive: true },
    forwardSecret: { label: "Forward secret", sensitive: true },
    verifyToken: { label: "Verify token", sensitive: true },
  },
};

/** Digits only, or null when it can't be a phone number. */
export function normalizePhone(raw: unknown): string | null {
  if (typeof raw !== "string" && typeof raw !== "number") {
    return null;
  }
  const digits = String(raw)
    .trim()
    .replace(/^whatsapp-cloud:/i, "")
    .replace(/[\s().+-]/g, "");
  return /^[1-9]\d{5,14}$/.test(digits) ? digits : null;
}

/** Keeps only the last 4 digits of any 8 to 15 digit number, as the Hermes patch does. */
export function maskPhones(text: string): string {
  return text.replace(/(?<!\d)\d{4,11}(\d{4})(?!\d)/g, "***$1");
}

/** https, or http on this machine only (tests). No query, so paths can be added to it. */
function cleanRouterUrl(raw: string): string {
  if (!URL.canParse(raw)) {
    return "";
  }
  const url = new URL(raw);
  const local = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    return "";
  }
  // The router is the only door to Meta. The sending key must never go there directly.
  const host = url.hostname.toLowerCase();
  if (host === "facebook.com" || host.endsWith(".facebook.com")) {
    return "";
  }
  if (url.username || url.password || url.search || url.hash) {
    return "";
  }
  return url.href.replace(/\/+$/, "");
}

/**
 * openclaw.json first, then the env names the Hermes adapter uses. An Agent's docker.env reaches the
 * container only for names docker-compose.yml lists, so openclaw.json is the normal place.
 */
export function resolveWhatsAppCloudAccount(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv = process.env,
): WhatsAppCloudAccount {
  const c = (cfg.channels?.[CHANNEL_ID] ?? {}) as WhatsAppCloudConfig;
  const text = (value: unknown, envName: string): string => {
    const own = typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
    return own || (env[`WHATSAPP_CLOUD_${envName}`]?.trim() ?? "");
  };
  const allowList = Array.isArray(c.allowFrom)
    ? c.allowFrom
    : (env.WHATSAPP_CLOUD_ALLOWED_USERS ?? "").split(",");
  // The env can't open a channel whose settings name a list.
  const open =
    c.dmPolicy || c.allowFrom
      ? c.dmPolicy === "open"
      : env.WHATSAPP_CLOUD_ALLOW_ALL_USERS?.trim().toLowerCase() === "true";
  const account = {
    accountId: "default",
    enabled: c.enabled !== false,
    phoneNumberId: text(c.phoneNumberId, "PHONE_NUMBER_ID"),
    routerBase: cleanRouterUrl(text(c.routerBase, "GRAPH_BASE")),
    sendKey: text(c.sendKey, "ACCESS_TOKEN"),
    forwardSecret: text(c.forwardSecret, "APP_SECRET"),
    verifyToken: text(c.verifyToken, "VERIFY_TOKEN"),
    humanContact: text(c.humanContact, "HUMAN_CONTACT").replace(/\s+/g, " "),
    // Any other value than "open" keeps the list.
    dmPolicy: open ? ("open" as const) : ("allowlist" as const),
    allowFrom: allowList.map(normalizePhone).filter((n): n is string => n !== null),
  };
  const problems = [
    !/^\d{5,30}$/.test(account.phoneNumberId) && "phoneNumberId",
    !account.routerBase && "routerBase",
    // Anything else in it could end up in an error text of fetch, with the key.
    !/^[\w-]+$/.test(account.sendKey) && "sendKey",
    // A short secret could be guessed from outside. The dashboard makes 64 characters.
    account.forwardSecret.length < 32 && "forwardSecret",
    account.verifyToken.length < 16 && "verifyToken",
  ].filter((p): p is string => typeof p === "string");
  return { ...account, problems };
}

export const isSenderAllowed = (account: WhatsAppCloudAccount, sender: string): boolean =>
  account.dmPolicy === "open" || account.allowFrom.includes(sender);
