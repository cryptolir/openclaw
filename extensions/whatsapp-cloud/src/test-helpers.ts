import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import type { OpenClawConfig } from "openclaw/plugin-sdk";
import { resolveWhatsAppCloudAccount, type WhatsAppCloudConfig } from "./settings.js";

export const SECRET = "f".repeat(64);
export const NUMBER_ID = "100000000000001";
export const SENDER = "15550000001";

export const configWith = (over: WhatsAppCloudConfig = {}): OpenClawConfig => ({
  channels: {
    "whatsapp-cloud": {
      phoneNumberId: NUMBER_ID,
      routerBase: "https://dashboard.example/api/runtime/whatsapp",
      sendKey: "wask_test",
      forwardSecret: SECRET,
      verifyToken: "v".repeat(32),
      humanContact: "Dana, dana@example.com",
      allowFrom: [`+${SENDER}`],
      ...over,
    },
  },
});

export const accountWith = (over: WhatsAppCloudConfig = {}) =>
  resolveWhatsAppCloudAccount(configWith(over), {});

export const sign = (body: string, secret = SECRET) =>
  `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

export const textMessage = (id: string, over: Record<string, unknown> = {}) => ({
  from: SENDER,
  id,
  timestamp: String(Math.floor(Date.now() / 1000)),
  type: "text",
  text: { body: "hi" },
  ...over,
});

/** The body the router forwards: Meta's shape with one message. */
export const forwarded = (message: Record<string, unknown>, phoneNumberId = NUMBER_ID) =>
  JSON.stringify({
    object: "whatsapp_business_account",
    entry: [
      {
        id: "agentglob",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { phone_number_id: phoneNumberId },
              contacts: [{ wa_id: SENDER, profile: { name: "Test Person" } }],
              messages: [message],
            },
          },
        ],
      },
    ],
  });

export async function readAll(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

export async function withServer(handler: RequestListener, fn: (url: string) => Promise<void>) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
