import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  createDedupeCache,
  isRequestBodyLimitError,
  readRequestBodyWithLimit,
} from "openclaw/plugin-sdk";
import { normalizePhone, type WhatsAppCloudAccount } from "./settings.js";

/** Caddy's limit for one message. */
const MAX_BODY_BYTES = 1024 * 1024;
const BODY_TIMEOUT_MS = 20_000;
/** The router never delivers a message older than 10 minutes. Some room for its retries and clocks. */
const MAX_AGE_MS = 15 * 60_000;

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(isObject) : []);

/** One message as Meta wrote it, with who sent it. */
export type CloudMessage = {
  id: string;
  sender: string;
  senderName?: string;
  timestampMs: number;
  raw: Json;
};

export type WebhookTarget = {
  account: WhatsAppCloudAccount;
  onMessage: (message: CloudMessage) => void;
  log: (line: string) => void;
};

let target: WebhookTarget | null = null;
/** Longer than MAX_AGE_MS both ways, so a message is forgotten only when it is too old to come back. */
const seen = createDedupeCache({ ttlMs: 2 * MAX_AGE_MS + 60_000, maxSize: 10_000 });

/** The connected account. Returns what stops it; a newer connection is left alone. */
export function setWebhookTarget(next: WebhookTarget): () => void {
  target = next;
  return () => {
    if (target === next) {
      target = null;
    }
  };
}

/** Constant-time compare of two strings of any length. */
function sameSecret(a: string, b: string): boolean {
  const hash = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(hash(a), hash(b));
}

/** The router signs the raw body the way Meta does: `sha256=<hex HMAC>`. */
export function verifySignature(body: string, header: unknown, secret: string): boolean {
  if (!secret || typeof header !== "string") {
    return false;
  }
  const mac = createHmac("sha256", secret).update(body, "utf8").digest("hex");
  return sameSecret(`sha256=${mac}`, header.trim().toLowerCase());
}

/** The messages for this number. Delivery reports and other numbers are left out. */
export function readMessages(payload: Json, phoneNumberId: string): CloudMessage[] {
  if (payload.object !== "whatsapp_business_account") {
    return [];
  }
  return list(payload.entry)
    .flatMap((entry) => list(entry.changes))
    .flatMap(({ field, value }) => {
      if (field !== "messages" || !isObject(value) || !isObject(value.metadata)) {
        return [];
      }
      if (value.metadata.phone_number_id !== phoneNumberId) {
        return [];
      }
      const contacts = list(value.contacts);
      return list(value.messages).flatMap((raw) => {
        const sender = normalizePhone(raw.from);
        const timestampMs = Number(raw.timestamp) * 1000;
        if (typeof raw.id !== "string" || !raw.id || !sender || !(timestampMs > 0)) {
          return [];
        }
        const profile = contacts.find((c) => c.wa_id === raw.from)?.profile;
        const name = isObject(profile) && typeof profile.name === "string" ? profile.name : "";
        return [{ id: raw.id, sender, senderName: name.trim() || undefined, timestampMs, raw }];
      });
    });
}

function answer(res: ServerResponse, status: number, text: string): void {
  res.statusCode = status;
  res.setHeader("content-type", "text/plain; charset=utf-8");
  res.end(text);
}

/** The dashboard's check before it calls the Agent connected. */
function answerChallenge(req: IncomingMessage, res: ServerResponse, account: WhatsAppCloudAccount) {
  const q = new URL(req.url ?? "/", "http://localhost").searchParams;
  const challenge = q.get("hub.challenge") ?? "";
  if (
    q.get("hub.mode") !== "subscribe" ||
    !sameSecret(q.get("hub.verify_token") ?? "", account.verifyToken) ||
    !/^[\w-]{1,256}$/.test(challenge)
  ) {
    return answer(res, 403, "forbidden");
  }
  return answer(res, 200, challenge);
}

export async function handleWhatsAppCloudWebhook(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const current = target;
  if (!current) {
    // The router tries again, so a message sent during a restart is not lost.
    return answer(res, 503, "not ready");
  }
  if (req.method === "GET") {
    return answerChallenge(req, res, current.account);
  }
  if (req.method !== "POST") {
    res.setHeader("allow", "GET, POST");
    return answer(res, 405, "method not allowed");
  }
  let body: string;
  try {
    body = await readRequestBodyWithLimit(req, {
      maxBytes: MAX_BODY_BYTES,
      timeoutMs: BODY_TIMEOUT_MS,
    });
  } catch (err) {
    const status = isRequestBodyLimitError(err, "PAYLOAD_TOO_LARGE") ? 413 : 400;
    return answer(res, status, "unreadable body");
  }
  if (!verifySignature(body, req.headers["x-hub-signature-256"], current.account.forwardSecret)) {
    current.log("message refused: bad signature");
    return answer(res, 401, "invalid signature");
  }
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    payload = null;
  }
  if (!isObject(payload)) {
    return answer(res, 400, "invalid body");
  }
  const now = Date.now();
  for (const message of readMessages(payload, current.account.phoneNumberId)) {
    // Signed bodies stay valid forever, so an old one or a second copy is dropped here.
    if (Math.abs(now - message.timestampMs) > MAX_AGE_MS) {
      current.log("message dropped: too old");
    } else if (seen.check(message.id, now)) {
      current.log("message dropped: already received");
    } else {
      current.onMessage(message);
    }
  }
  // Before the model runs: the router waits 60 seconds at most and would send it again.
  return answer(res, 200, "ok");
}
