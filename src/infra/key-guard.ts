/**
 * Key guard (AgentGlob). On a guarded Agent the container holds only stand-in keys, and the
 * shared AI providers are reached through a guard on the same server that puts in the real key.
 *
 * `KEY_GUARD=1` is the only switch. The addresses are fixed here on purpose: they must never come
 * from a variable or a settings file, because the model can write both and could then point a key
 * at its own server. Anything but exactly "1" means off, and off changes nothing.
 */
const KEY_GUARD_BASE_URLS = {
  venice: "http://venice.key-guard:8787/venice",
  openrouter: "http://openrouter.key-guard:8787/openrouter",
  openai: "http://openai.key-guard:8787/openai",
  brave: "http://brave.key-guard:8787/brave",
  elevenlabs: "http://elevenlabs.key-guard:8787/elevenlabs",
} as const;

export type KeyGuardProvider = keyof typeof KEY_GUARD_BASE_URLS;

export const KEY_GUARD_OPENAI_HOST = "openai.key-guard";

export function isKeyGuardOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.KEY_GUARD === "1";
}

/** The addresses a settings file may name for a provider's own API. */
export const OWN_BASE_URLS: Record<"venice" | "openrouter" | "openai" | "elevenlabs", string> = {
  venice: "https://api.venice.ai/api/v1",
  openrouter: "https://openrouter.ai/api/v1",
  openai: "https://api.openai.com/v1",
  elevenlabs: "https://api.elevenlabs.io",
};

/** A configured address: the provider's own one becomes the guard's, any other address stays. */
export function configuredWithKeyGuard(
  provider: keyof typeof OWN_BASE_URLS,
  configured: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const own = OWN_BASE_URLS[provider];
  return configured.trim().replace(/\/+$/, "") === own
    ? withKeyGuard(provider, own, env)
    : configured;
}

/** Is this one of the guard's addresses? A file the gateway wrote while guarded may still hold one. */
export function isKeyGuardAddress(baseUrl: unknown): boolean {
  return (
    typeof baseUrl === "string" &&
    (Object.values(KEY_GUARD_BASE_URLS) as string[]).includes(baseUrl.trim().replace(/\/+$/, ""))
  );
}

/** The guard's address for this provider on a guarded Agent, else the provider's own address. */
export function withKeyGuard(
  provider: KeyGuardProvider,
  ownBaseUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return isKeyGuardOn(env) ? KEY_GUARD_BASE_URLS[provider] : ownBaseUrl;
}
