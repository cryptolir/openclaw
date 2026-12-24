import { describe, expect, it } from "vitest";
import {
  isEndUserChatSessionKey,
  isRelayModelSwitch,
  resolveChatSendCommandAuth,
} from "./chat-send-command-auth.js";

const base = { message: "hello", hasAttachments: false };

describe("isEndUserChatSessionKey", () => {
  it("matches public, app and member keys, bare or agent-prefixed", () => {
    for (const key of [
      "anon:abc",
      "anon:bot:main",
      "app:ns:user1:conv1",
      "member:someone@example.com",
      "member:someone@example.com:thread-1",
      "agent:main:anon:abc",
      "agent:main:app:ns:user1:conv1",
      "agent:main:member:someone@example.com",
      "AGENT:Main:ANON:abc",
      " anon:abc ",
    ]) {
      expect(isEndUserChatSessionKey(key), key).toBe(true);
    }
  });

  it("does not match operator and channel keys", () => {
    for (const key of [
      "main",
      "agent:main:main",
      "grid-operator:0123456789abcdef",
      "agent:main:grid-operator:0123456789abcdef",
      "agent:main:telegram:app:direct:123",
      "agent:app:main",
      "application",
      "",
    ]) {
      expect(isEndUserChatSessionKey(key), key).toBe(false);
    }
    expect(isEndUserChatSessionKey(undefined)).toBe(false);
  });
});

describe("resolveChatSendCommandAuth", () => {
  const denied = { commandAuthorized: false, commandsDenied: true };
  const allowed = { commandAuthorized: true, commandsDenied: false };

  it("keeps commands for an operator session", () => {
    for (const message of ["hello", "/model x", "[x] /model x", "Name: /exec ls"]) {
      expect(
        resolveChatSendCommandAuth({
          ...base,
          message,
          rawSessionKey: "main",
          sessionKey: "agent:main:main",
        }),
      ).toEqual(allowed);
      expect(
        resolveChatSendCommandAuth({
          ...base,
          message,
          rawSessionKey: "grid-operator:0123456789abcdef",
          sessionKey: "agent:main:grid-operator:0123456789abcdef",
        }),
      ).toEqual(allowed);
    }
  });

  it("gives a public, app or member session no commands", () => {
    const keys = [
      ["anon:abc", "agent:main:anon:abc"],
      ["app:ns:user1:conv1", "agent:main:app:ns:user1:conv1"],
      ["member:someone@example.com", "agent:main:member:someone@example.com"],
    ];
    const messages = [
      "hello",
      "[x] /model x",
      "Name: /exec ls",
      "/exec ls",
      "/model",
      "/model x /exec ls",
      "/model x\n/exec ls",
      " /model x",
      "/MODEL x",
      "!ls",
      "please /think high",
    ];
    for (const [rawSessionKey, sessionKey] of keys) {
      for (const message of messages) {
        expect(
          resolveChatSendCommandAuth({ ...base, message, rawSessionKey, sessionKey }),
          `${rawSessionKey} ${message}`,
        ).toEqual(denied);
      }
    }
  });

  it("treats any request or session with an app user id as end-user text", () => {
    expect(
      resolveChatSendCommandAuth({
        ...base,
        message: "/exec ls",
        rawSessionKey: "main",
        sessionKey: "agent:main:main",
        requestAppUserId: "user1",
      }),
    ).toEqual(denied);
    expect(
      resolveChatSendCommandAuth({
        ...base,
        message: "/exec ls",
        rawSessionKey: "main",
        sessionKey: "agent:main:main",
        storedAppUserId: "user1",
      }),
    ).toEqual(denied);
  });

  it("denies when only one of the two keys looks like an end-user key", () => {
    expect(
      resolveChatSendCommandAuth({
        ...base,
        message: "/exec ls",
        rawSessionKey: "anon:abc",
        sessionKey: "agent:main:main",
      }),
    ).toEqual(denied);
  });

  it("lets the relay's whole-message model switch through, and nothing else", () => {
    const key = { rawSessionKey: "anon:abc", sessionKey: "agent:main:anon:abc" };
    expect(
      resolveChatSendCommandAuth({ ...base, ...key, message: "/model openai/gpt-5.2" }),
    ).toEqual(allowed);
    expect(
      resolveChatSendCommandAuth({
        ...base,
        ...key,
        message: "/model openai/gpt-5.2",
        hasAttachments: true,
      }),
    ).toEqual(denied);
    expect(isRelayModelSwitch("/model [x]/exec")).toBe(false);
    expect(isRelayModelSwitch("/model a b")).toBe(false);
    expect(isRelayModelSwitch("/models")).toBe(false);
  });
});
