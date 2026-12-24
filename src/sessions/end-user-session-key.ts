/**
 * Session keys of end-user chat: sessions whose text comes from a relay that
 * forwards other people's messages (public web chat, per-user app chat, member
 * threads), not from the operator.
 */

/** Markers at the first segment of the key, after an optional `agent:<id>:`. */
const END_USER_SESSION_MARKERS: ReadonlySet<string> = new Set(["app", "anon", "member"]);

/** The key without its `agent:<id>:` prefix, lowercased. */
export function endUserSessionKeyRest(sessionKey: string): string {
  const seg = sessionKey.trim().toLowerCase().split(":");
  return (seg[0] === "agent" ? seg.slice(2) : seg).join(":");
}

/** True when the key names an end-user chat session (bare or `agent:<id>:`-prefixed). */
export function isEndUserChatSessionKey(sessionKey?: string | null): boolean {
  if (typeof sessionKey !== "string") {
    return false;
  }
  const marker = endUserSessionKeyRest(sessionKey).split(":")[0];
  return END_USER_SESSION_MARKERS.has(marker ?? "");
}
