import { isUtf8 } from "node:buffer";
import type { WhatsAppCloudAccount } from "./settings.js";

/**
 * The four calls the AgentGlob router allows (openclaw-dashboard lib/whatsapp-router.ts). The paths keep
 * Meta's shape; the router swaps the sending key for the real token. Nothing here ever calls Meta.
 */
const GRAPH_VERSION = "v27.0";
const TIMEOUT_MS = 45_000;
const BUSY_WAIT_MS = 1_500;
/** The router's limit, both ways. */
export const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

type Json = Record<string, unknown>;

async function call(
  account: WhatsAppCloudAccount,
  url: string,
  init: RequestInit = {},
  retries = 2,
): Promise<Response> {
  const res = await fetch(url, {
    ...init,
    headers: { ...init.headers, authorization: `Bearer ${account.sendKey}` },
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.ok) {
    return res;
  }
  const body = (await res.json().catch(() => null)) as { error?: { message?: unknown } } | null;
  // Only "too busy": it says nothing was sent. After a timeout the message may have gone out.
  if (res.status === 429 && retries > 0) {
    await new Promise((resolve) => setTimeout(resolve, BUSY_WAIT_MS));
    return call(account, url, init, retries - 1);
  }
  const why = typeof body?.error?.message === "string" ? body.error.message.slice(0, 200) : "";
  throw new Error(`WhatsApp router answered ${res.status}${why ? `: ${why}` : ""}`);
}

const numberUrl = (account: WhatsAppCloudAccount, path: string) =>
  `${account.routerBase}/${GRAPH_VERSION}/${account.phoneNumberId}/${path}`;

async function postMessage(account: WhatsAppCloudAccount, message: Json): Promise<string> {
  const res = await call(account, numberUrl(account, "messages"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", ...message }),
  });
  const body = (await res.json()) as { messages?: Array<{ id?: string }> };
  return body.messages?.[0]?.id ?? "";
}

const envelope = (to: string, type: string, block: Json, replyTo?: string): Json => ({
  recipient_type: "individual",
  to,
  type,
  [type]: block,
  ...(replyTo ? { context: { message_id: replyTo } } : {}),
});

/** Returns the message id. */
export const sendText = (
  account: WhatsAppCloudAccount,
  to: string,
  body: string,
  replyTo?: string,
): Promise<string> =>
  postMessage(account, envelope(to, "text", { body, preview_url: true }, replyTo));

/** Marks the message read and shows "typing…" for up to 25 seconds. */
export async function sendTyping(account: WhatsAppCloudAccount, messageId: string): Promise<void> {
  await postMessage(account, {
    status: "read",
    message_id: messageId,
    typing_indicator: { type: "text" },
  });
}

export type OutgoingFile = { buffer: Buffer; contentType?: string; fileName?: string };

/** How WhatsApp can show a file. Anything it can't play or draw goes as a document. */
export function mediaKind(mime: string, bytes: number): "image" | "video" | "audio" | "document" {
  if (/^image\/(jpeg|png)$/.test(mime) && bytes <= MAX_IMAGE_BYTES) {
    return "image";
  }
  if (/^video\/(mp4|3gpp)$/.test(mime)) {
    return "video";
  }
  if (/^audio\/(aac|amr|mpeg|mp4|ogg)$/.test(mime)) {
    return "audio";
  }
  return "document";
}

export type UploadedFile = { id: string; kind: ReturnType<typeof mediaKind>; fileName: string };

export async function uploadFile(
  account: WhatsAppCloudAccount,
  file: OutgoingFile,
): Promise<UploadedFile> {
  if (file.buffer.byteLength > MAX_FILE_BYTES) {
    throw new Error("files can be at most 16 MB");
  }
  const unknown = "application/octet-stream";
  const own = file.contentType?.split(";")[0]?.trim().toLowerCase() || unknown;
  const looksLikeText = own === unknown && isUtf8(file.buffer) && !file.buffer.includes(0);
  // Meta takes text files as plain text only. The file keeps its name, so it still opens as CSV.
  const mime =
    looksLikeText || /^(text\/.+|application\/(json|xml|yaml|x-yaml))$/.test(own)
      ? "text/plain"
      : own;
  const fileName = file.fileName?.trim() || "file";
  const form = new FormData();
  form.set("messaging_product", "whatsapp");
  form.set("type", mime);
  form.set("file", new Blob([new Uint8Array(file.buffer)], { type: mime }), fileName);
  const res = await call(account, numberUrl(account, "media"), { method: "POST", body: form });
  const { id } = (await res.json()) as { id?: unknown };
  if (typeof id !== "string" || !id) {
    throw new Error("WhatsApp router gave no file id");
  }
  return { id, kind: mediaKind(mime, file.buffer.byteLength), fileName };
}

/** Audio can't carry a caption, so the caller sends that text apart. */
export const sendFile = (
  account: WhatsAppCloudAccount,
  to: string,
  { id, kind, fileName }: UploadedFile,
  caption?: string,
  replyTo?: string,
): Promise<string> => {
  const block = {
    id,
    ...(caption && kind !== "audio" ? { caption } : {}),
    ...(kind === "document" ? { filename: fileName } : {}),
  };
  return postMessage(account, envelope(to, kind, block, replyTo));
};

/** The body, or an error once it passes `max`, without reading the rest. */
async function readCapped(res: Response, max: number): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.byteLength;
    if (size > max) {
      throw new Error("files can be at most 16 MB");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function downloadFile(
  account: WhatsAppCloudAccount,
  mediaId: string,
): Promise<{ buffer: Buffer; contentType?: string }> {
  if (!/^\d{1,40}$/.test(mediaId)) {
    throw new Error("unexpected file id");
  }
  const res = await call(account, `${account.routerBase}/${GRAPH_VERSION}/${mediaId}`);
  const info = (await res.json()) as { url?: unknown; mime_type?: unknown };
  // The sending key goes along, so only an address on the router itself is followed.
  if (typeof info.url !== "string" || !info.url.startsWith(`${account.routerBase}/file/`)) {
    throw new Error("the file's address is not on the router");
  }
  const file = await call(account, info.url);
  return {
    buffer: await readCapped(file, MAX_FILE_BYTES),
    contentType: typeof info.mime_type === "string" ? info.mime_type : undefined,
  };
}
