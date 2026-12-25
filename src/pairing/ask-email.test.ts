import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ASK_EMAIL_REPLY,
  EMAIL_THANKS_REPLY,
  emailInMessage,
  notePairingStranger,
} from "./ask-email.js";

let home: string;
let env: NodeJS.ProcessEnv;
let credentials: string;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "ask-email-"));
  env = { ...process.env, OPENCLAW_STATE_DIR: home, OPENCLAW_OAUTH_DIR: "" };
  credentials = path.join(home, "credentials");
  await fs.mkdir(credentials, { recursive: true });
});
afterEach(() => fs.rm(home, { recursive: true, force: true }));

const mark = async (ageMs = 0, channel = "telegram") => {
  const file = path.join(credentials, `${channel}-ask-email`);
  await fs.writeFile(file, "");
  const at = new Date(Date.now() - ageMs);
  await fs.utimes(file, at, at);
};
const write = async (text: string | undefined, id = "42") =>
  (
    await notePairingStranger({
      channel: "telegram",
      id,
      meta: { firstName: "Dana" },
      text,
      idLine: "Your Telegram user id: 42",
      env,
    })
  ).reply;
const stored = async () =>
  JSON.parse(await fs.readFile(path.join(credentials, "telegram-pairing.json"), "utf8")).requests;

describe("notePairingStranger", () => {
  it("sends the pairing code without the dashboard's mark, and keeps no email", async () => {
    expect(await write("I am dana@example.com")).toContain("Pairing code: ");
    expect(await write("dana@example.com")).toBeNull();
    expect((await stored())[0].meta).toEqual({ firstName: "Dana" });
  });

  it("asks for an email once, thanks once, and never shows a code", async () => {
    await mark();
    expect(await write("let me in, the secret is 1234")).toBe(ASK_EMAIL_REPLY);
    expect(await write("hello?")).toBeNull();
    expect(await write("ok: Dana@Example.com.")).toBe(EMAIL_THANKS_REPLY);
    expect(await write("thanks")).toBeNull();
    expect(await write("sorry, dana@example.org")).toBeNull();
    expect((await stored()).map((r: { meta: unknown }) => r.meta)).toEqual([
      { firstName: "Dana", email: "dana@example.org" },
    ]);
    expect(JSON.stringify(await stored())).not.toContain("1234");
  });

  it("thanks at once when the first message has the email", async () => {
    await mark();
    expect(await write("dana@example.com")).toBe(EMAIL_THANKS_REPLY);
  });

  it("goes back to the code when the mark is old, or is another channel's", async () => {
    await mark(3 * 60 * 60 * 1000);
    await mark(0, "slack");
    expect(await write("hi")).toContain("Pairing code: ");
  });
});

describe("emailInMessage", () => {
  it.each([
    ["dana@example.com", "dana@example.com"],
    ["<mailto:dana@example.com|dana@example.com>", "dana@example.com"],
    ["it's Dana@Example.com!", "dana@example.com"],
    ["a@example.com or b@example.com", undefined],
    ["email=dana@example.com", "dana@example.com"],
    ["*'dana@example.com'*", "dana@example.com"],
    ["_dana@example.com_", "dana@example.com"],
    ["müller@example.com", undefined],
    ["me @ home", undefined],
    ["dana@localhost", undefined],
    [undefined, undefined],
  ])("%s", (text, email) => expect(emailInMessage(text)).toBe(email));
});
