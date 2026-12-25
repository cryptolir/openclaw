/**
 * Session keys of end-user chat: sessions whose text comes from a relay that
 * forwards other people's messages (public web chat, per-user app chat, member
 * threads, messages another Agent wrote on a Grid), not from the operator.
 */

/**
 * Markers of an end-user chat key. The relay puts one at the first segment
 * (after an optional `agent:<id>:`); a key that carries one as any whole
 * segment is treated the same, so a prefix in front does not change the
 * answer. `grid` is the exact segment: `grid-operator` (the operator's own
 * console) does not match.
 */
const END_USER_SESSION_MARKERS: ReadonlySet<string> = new Set(["app", "anon", "member", "grid"]);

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
  return endUserSessionKeyRest(sessionKey)
    .split(":")
    .some((segment) => END_USER_SESSION_MARKERS.has(segment.trim()));
}
