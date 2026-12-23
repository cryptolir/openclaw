import type { RequestListener } from "node:http";
import { describe, expect, it } from "vitest";
import {
  downloadFile,
  mediaKind,
  sendFile,
  sendText,
  sendTyping,
  uploadFile,
} from "./router-api.js";
import { accountWith, NUMBER_ID, readAll, SENDER, withServer } from "./test-helpers.js";

type Seen = { method?: string; path?: string; key?: string; body: string };

async function withRouter(
  fn: (account: ReturnType<typeof accountWith>, seen: Seen[]) => Promise<void>,
  answers: (path: string, base: string) => unknown = () => ({}),
) {
  const seen: Seen[] = [];
  let base = "";
  const handler: RequestListener = (req, res) => {
    void readAll(req).then((body) => {
      const path = req.url ?? "";
      seen.push({
        method: req.method,
        path,
        key: req.headers.authorization,
        body: body.toString("latin1"),
      });
      const answer = answers(path, base);
      if (answer instanceof Error) {
        res.statusCode = 403;
        res.end(JSON.stringify({ error: { message: answer.message } }));
      } else {
        res.end(typeof answer === "string" ? answer : JSON.stringify(answer));
      }
    });
  };
  await withServer(handler, async (url) => {
    base = `${url}/api/runtime/whatsapp`;
    await fn(accountWith({ routerBase: base }), seen);
  });
  for (const s of seen) {
    expect(s.key).toBe("Bearer wask_test");
  }
}

const messages = `/api/runtime/whatsapp/v27.0/${NUMBER_ID}/messages`;

describe("router calls", () => {
  it("sends text with the send key", async () => {
    await withRouter(
      async (account, seen) => {
        expect(await sendText(account, SENDER, "hello", "wamid.q")).toBe("wamid.out");
        expect(seen).toHaveLength(1);
        expect(seen[0]).toMatchObject({ method: "POST", path: messages });
        expect(JSON.parse(seen[0]?.body ?? "")).toEqual({
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: SENDER,
          type: "text",
          text: { body: "hello", preview_url: true },
          context: { message_id: "wamid.q" },
        });
      },
      () => ({ messages: [{ id: "wamid.out" }] }),
    );
  });

  it("uploads a file, then sends it", async () => {
    await withRouter(
      async (account, seen) => {
        const file = {
          buffer: Buffer.from("%PDF-1.4"),
          contentType: "application/pdf",
          fileName: "a.pdf",
        };
        const uploaded = await uploadFile(account, file);
        expect(await sendFile(account, SENDER, uploaded, "the file")).toBe("wamid.out");
        expect(seen.map((s) => s.path)).toEqual([
          messages.replace("/messages", "/media"),
          messages,
        ]);
        expect(seen[0]?.body).toContain('filename="a.pdf"');
        expect(seen[0]?.body).toContain("%PDF-1.4");
        expect(JSON.parse(seen[1]?.body ?? "")).toMatchObject({
          type: "document",
          document: { id: "777", caption: "the file", filename: "a.pdf" },
        });
      },
      (path) => (path.endsWith("/media") ? { id: "777" } : { messages: [{ id: "wamid.out" }] }),
    );
  });

  it("marks a message read with the typing signal", async () => {
    await withRouter(async (account, seen) => {
      await sendTyping(account, "wamid.in");
      expect(JSON.parse(seen[0]?.body ?? "")).toEqual({
        messaging_product: "whatsapp",
        status: "read",
        message_id: "wamid.in",
        typing_indicator: { type: "text" },
      });
    });
  });

  it("fetches a file through the router", async () => {
    await withRouter(
      async (account) => {
        const file = await downloadFile(account, "888");
        expect([file.buffer.toString(), file.contentType]).toEqual(["file-bytes", "image/jpeg"]);
      },
      (path, base) =>
        path.includes("/file/")
          ? "file-bytes"
          : { url: `${base}/file/sealed`, mime_type: "image/jpeg" },
    );
  });

  it("never follows a file address outside the router", async () => {
    await withRouter(
      async (account, seen) => {
        await expect(downloadFile(account, "888")).rejects.toThrow("not on the router");
        await expect(downloadFile(account, "../messages")).rejects.toThrow("unexpected file id");
        expect(seen).toHaveLength(1);
      },
      () => ({ url: "https://lookaside.fbsbx.com/x" }),
    );
  });

  it("tries again only when the router is busy", async () => {
    let calls = 0;
    await withServer(
      (_req, res) => {
        calls += 1;
        res.statusCode = calls === 1 ? 429 : 502;
        res.end("{}");
      },
      async (routerBase) => {
        await expect(sendText(accountWith({ routerBase }), SENDER, "x")).rejects.toThrow("502");
        expect(calls).toBe(2);
      },
    );
  });

  it("sends a CSV as plain text with its own name", async () => {
    await withRouter(
      async (account, seen) => {
        const file = { buffer: Buffer.from("a,b"), contentType: "text/csv", fileName: "a.csv" };
        expect(await uploadFile(account, file)).toEqual({
          id: "777",
          kind: "document",
          fileName: "a.csv",
        });
        expect(seen[0]?.body).toContain("Content-Type: text/plain");
      },
      () => ({ id: "777" }),
    );
  });

  it("sends a file without a type as text only when it is text", async () => {
    await withRouter(
      async (account, seen) => {
        await uploadFile(account, { buffer: Buffer.from("a: 1"), fileName: "a.yaml" });
        await uploadFile(account, { buffer: Buffer.from([0, 1, 255]), fileName: "a.bin" });
        expect(seen[0]?.body).toContain("Content-Type: text/plain");
        expect(seen[1]?.body).toContain("Content-Type: application/octet-stream");
      },
      () => ({ id: "777" }),
    );
  });

  it("says why the router refused", async () => {
    await withRouter(
      async (account) => {
        await expect(sendText(account, SENDER, "x")).rejects.toThrow("403: not on the list");
      },
      () => new Error("not on the list"),
    );
  });
});

describe("mediaKind", () => {
  it.each([
    ["image/png", 10, "image"],
    ["image/png", 6 * 1024 * 1024, "document"],
    ["image/gif", 10, "document"],
    ["video/mp4", 10, "video"],
    ["audio/ogg", 10, "audio"],
    ["audio/wav", 10, "document"],
  ])("sends %s of %i bytes as %s", (mime, bytes, kind) => {
    expect(mediaKind(mime, bytes)).toBe(kind);
  });
});
