import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accountWith, forwarded, sign, textMessage, withServer } from "./test-helpers.js";
import { handleWhatsAppCloudWebhook, setWebhookTarget, type CloudMessage } from "./webhook.js";

const HOOK = "/whatsapp-cloud/webhook";
const onMessage = vi.fn<(message: CloudMessage) => void>();
const log = vi.fn<(line: string) => void>();
let stop: () => void;

beforeEach(() => {
  onMessage.mockReset();
  log.mockReset();
  stop = setWebhookTarget({ account: accountWith(), onMessage, log });
});
afterEach(() => stop());

const listen = (fn: (url: string) => Promise<void>) =>
  withServer((req, res) => void handleWhatsAppCloudWebhook(req, res), fn);

const post = (url: string, body: string, signature: string | null = sign(body)) =>
  fetch(`${url}${HOOK}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(signature === null ? {} : { "x-hub-signature-256": signature }),
    },
    body,
  }).then((r) => r.status);

describe("signature", () => {
  it("takes a rightly signed message, also when it isn't plain ASCII", async () => {
    await listen(async (url) => {
      const body = forwarded(textMessage("wamid.sig1", { text: { body: "שלום 👋" } }));
      expect(await post(url, body)).toBe(200);
    });
    expect(onMessage).toHaveBeenCalledOnce();
    expect(onMessage.mock.calls[0]?.[0]).toMatchObject({
      id: "wamid.sig1",
      sender: "15550000001",
      senderName: "Test Person",
    });
  });

  it("refuses a wrong, missing or moved signature", async () => {
    await listen(async (url) => {
      const body = forwarded(textMessage("wamid.sig2"));
      expect(await post(url, body, sign(body, "not-the-secret"))).toBe(401);
      expect(await post(url, body, null)).toBe(401);
      expect(await post(url, body, "sha256=")).toBe(401);
      expect(await post(url, `${body} `, sign(body))).toBe(401);
    });
    expect(onMessage).not.toHaveBeenCalled();
  });

  it("answers the dashboard's empty test body", async () => {
    const body = JSON.stringify({ object: "whatsapp_business_account", entry: [] });
    await listen(async (url) => {
      expect(await post(url, body)).toBe(200);
      expect(await post(url, body, sign(body, "not-the-secret"))).toBe(401);
    });
  });
});

describe("replays", () => {
  it("takes a message once", async () => {
    await listen(async (url) => {
      const body = forwarded(textMessage("wamid.twice"));
      expect(await post(url, body)).toBe(200);
      // 200 again, or the router would keep trying.
      expect(await post(url, body)).toBe(200);
    });
    expect(onMessage).toHaveBeenCalledOnce();
  });

  it("drops a signed message that is old, from the future or has no time", async () => {
    const at = (ms: number) => String(Math.floor((Date.now() + ms) / 1000));
    await listen(async (url) => {
      for (const timestamp of [at(-20 * 60_000), at(20 * 60_000), undefined]) {
        const body = forwarded(textMessage(`wamid.time${timestamp}`, { timestamp }));
        expect(await post(url, body)).toBe(200);
      }
    });
    expect(onMessage).not.toHaveBeenCalled();
  });
});

describe("other requests", () => {
  it("drops a message for another number", async () => {
    await listen(async (url) => {
      expect(await post(url, forwarded(textMessage("wamid.other"), "999999"))).toBe(200);
    });
    expect(onMessage).not.toHaveBeenCalled();
  });

  it("answers the challenge only with the verify token", async () => {
    await listen(async (url) => {
      const ask = (token: string) =>
        fetch(`${url}${HOOK}?hub.mode=subscribe&hub.verify_token=${token}&hub.challenge=42ab`);
      const good = await ask("v".repeat(32));
      expect([good.status, await good.text()]).toEqual([200, "42ab"]);
      expect((await ask("wrong")).status).toBe(403);
    });
  });

  it("refuses other methods, bodies that are not JSON and bodies over 1 MB", async () => {
    await listen(async (url) => {
      expect((await fetch(`${url}${HOOK}`, { method: "PUT" })).status).toBe(405);
      expect(await post(url, "null")).toBe(400);
      expect(await post(url, "{")).toBe(400);
      const tooBig = await post(url, "x".repeat(1024 * 1024 + 1)).catch(() => "closed");
      expect([413, "closed"]).toContain(tooBig);
    });
  });

  it("asks the router to try again while the channel is down", async () => {
    stop();
    await listen(async (url) => {
      expect(await post(url, forwarded(textMessage("wamid.down")))).toBe(503);
    });
  });

  it("keeps the newer connection when an older one stops late", async () => {
    const older = stop;
    stop = setWebhookTarget({ account: accountWith(), onMessage, log });
    older();
    await listen(async (url) => {
      expect(await post(url, forwarded(textMessage("wamid.newer")))).toBe(200);
    });
    expect(onMessage).toHaveBeenCalledOnce();
  });
});
