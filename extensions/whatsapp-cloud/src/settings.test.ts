import { describe, expect, it } from "vitest";
import { isSenderAllowed, maskPhones, resolveWhatsAppCloudAccount } from "./settings.js";
import { accountWith, configWith, SECRET, SENDER } from "./test-helpers.js";

describe("resolveWhatsAppCloudAccount", () => {
  it("reads openclaw.json", () => {
    const account = accountWith();
    expect(account.problems).toEqual([]);
    expect(account.allowFrom).toEqual([SENDER]);
  });

  it("falls back to the env names of the Hermes adapter", () => {
    const account = resolveWhatsAppCloudAccount(
      {},
      {
        WHATSAPP_CLOUD_PHONE_NUMBER_ID: "12345",
        WHATSAPP_CLOUD_ACCESS_TOKEN: "wask_env",
        WHATSAPP_CLOUD_APP_SECRET: SECRET,
        WHATSAPP_CLOUD_VERIFY_TOKEN: "v".repeat(32),
        WHATSAPP_CLOUD_GRAPH_BASE: "https://dashboard.example/api/runtime/whatsapp/",
        WHATSAPP_CLOUD_ALLOWED_USERS: "+1 555 000 0001, 15550000002",
        WHATSAPP_CLOUD_HUMAN_CONTACT: "Dana,\n dana@example.com",
      },
    );
    expect(account.problems).toEqual([]);
    expect(account.routerBase).toBe("https://dashboard.example/api/runtime/whatsapp");
    expect(account.allowFrom).toEqual(["15550000001", "15550000002"]);
    expect(account.humanContact).toBe("Dana, dana@example.com");
  });

  it("names what is missing, never a value", () => {
    const { problems } = accountWith({ sendKey: "", forwardSecret: "short" });
    expect(problems).toEqual(["sendKey", "forwardSecret"]);
  });

  it("refuses a send key that fetch would print in an error", () => {
    expect(accountWith({ sendKey: "wask_a\nb" }).problems).toEqual(["sendKey"]);
  });

  it("keeps the list when only the env says everyone", () => {
    const cfg = configWith();
    const env = { WHATSAPP_CLOUD_ALLOW_ALL_USERS: "true" };
    expect(resolveWhatsAppCloudAccount(cfg, env).dmPolicy).toBe("allowlist");
    expect(resolveWhatsAppCloudAccount({}, env).dmPolicy).toBe("open");
  });

  it.each([
    "https://graph.facebook.com",
    "https://GRAPH.facebook.com/v27.0",
    "http://dashboard.example/api/runtime/whatsapp",
    "https://user:pass@dashboard.example",
    "not a url",
  ])("refuses %s as the router", (routerBase) => {
    expect(accountWith({ routerBase }).problems).toEqual(["routerBase"]);
  });
});

describe("isSenderAllowed", () => {
  it("lets in only the list, and nobody when there is none", () => {
    expect(isSenderAllowed(accountWith(), SENDER)).toBe(true);
    expect(isSenderAllowed(accountWith(), "15550000009")).toBe(false);
    expect(isSenderAllowed(accountWith({ allowFrom: [] }), SENDER)).toBe(false);
  });

  it("lets in whoever the router sends when the policy is open", () => {
    const open = accountWith({ dmPolicy: "open", allowFrom: [] });
    expect(isSenderAllowed(open, "15550000009")).toBe(true);
  });
});

describe("maskPhones", () => {
  it("keeps the last 4 digits", () => {
    expect(maskPhones("reply to +15550000001 failed (956 chars)")).toBe(
      "reply to +***0001 failed (956 chars)",
    );
    expect(maskPhones("agent:main:whatsapp-cloud:direct:15550000001")).toBe(
      "agent:main:whatsapp-cloud:direct:***0001",
    );
  });
});
