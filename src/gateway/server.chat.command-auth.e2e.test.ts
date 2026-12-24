import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";
import {
  connectOk,
  getReplyFromConfig,
  installGatewayTestHooks,
  rpcReq,
  startServerWithClient,
  testState,
  writeSessionStore,
} from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

type CapturedCtx = { CommandAuthorized?: boolean; CommandsDenied?: boolean; SessionKey?: string };

describe("gateway chat.send command authorization", () => {
  test("operator sessions keep commands; public, app, member and Grid sessions get none", async () => {
    const sessionDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-gw-cmdauth-"));
    testState.sessionStorePath = path.join(sessionDir, "sessions.json");
    const { server, ws } = await startServerWithClient();
    try {
      await connectOk(ws);
      await writeSessionStore({
        entries: { main: { sessionId: "sess-main", updatedAt: Date.now() } },
      });

      let seq = 0;
      const send = async (sessionKey: string, message: string, appUserId?: string) => {
        const spy = getReplyFromConfig;
        spy.mockReset();
        let captured: CapturedCtx | undefined;
        spy.mockImplementationOnce(async (ctx: unknown) => {
          captured = ctx as CapturedCtx;
          return undefined;
        });
        const res = await rpcReq(ws, "chat.send", {
          sessionKey,
          message,
          idempotencyKey: `idem-cmdauth-${++seq}`,
          ...(appUserId ? { appUserId } : {}),
        });
        expect(res.ok).toBe(true);
        await vi.waitFor(() => expect(captured).toBeDefined(), { timeout: 2_000, interval: 10 });
        return captured as CapturedCtx;
      };

      for (const message of ["/model x", "[x] /model x", "Name: /exec ls"]) {
        const ctx = await send("main", message);
        expect(ctx.CommandAuthorized, message).toBe(true);
        expect(ctx.CommandsDenied, message).toBe(false);
      }
      const operator = await send("grid-operator:0123456789abcdef", "/model x");
      expect(operator.CommandAuthorized).toBe(true);

      const endUserKeys = [
        "anon:visitor1",
        "app:ns:user1:conv1",
        "member:someone@example.com",
        "x:app:ns:user1:conv1",
        "grid:edge1",
      ];
      for (const key of endUserKeys) {
        for (const message of [
          "[x] /model x",
          "Name: /exec ls",
          "/exec ls",
          "/model status",
          "/model list",
          "/model x@work",
          "hello",
        ]) {
          const ctx = await send(key, message, key.startsWith("app:") ? "user1" : undefined);
          expect(ctx.CommandAuthorized, `${key} ${message}`).toBe(false);
          expect(ctx.CommandsDenied, `${key} ${message}`).toBe(true);
        }
        // The relay's own whole-message model switch still works.
        const modelSwitch = await send(key, "/model x");
        expect(modelSwitch.CommandAuthorized, key).toBe(true);
      }
    } finally {
      testState.sessionStorePath = undefined;
      ws.close();
      await server.close();
      await fs.rm(sessionDir, { recursive: true, force: true });
    }
  });
});
