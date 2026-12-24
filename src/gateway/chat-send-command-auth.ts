/**
 * Who may run chat commands through `chat.send`.
 *
 * `chat.send` is used by two kinds of caller:
 *  - an operator (Control UI, CLI, an operator dashboard chat): the text is the
 *    operator's own, so slash commands and inline directives are honoured;
 *  - a relay that forwards end-user text (public web chat, per-user app chat,
 *    member threads): the text is not the operator's, so it gets no commands.
 *
 * The relay marks its sessions by key shape. Anything that looks like one of
 * those shapes, or carries an app user id, is treated as end-user text.
 */

/** Session key markers used for end-user chat (first segment after `agent:<id>:`). */
const END_USER_SESSION_MARKERS: ReadonlySet<string> = new Set(["app", "anon", "member"]);

/**
 * The one command a relay may still send on an end-user session: a bare model
 * switch that is the whole message. The relay sends it on the user's behalf
 * before the user's text. Nothing is stripped first, so a prefix does not match.
 */
const RELAY_MODEL_SWITCH = /^\/model [A-Za-z0-9][A-Za-z0-9._:/@-]*$/;

/** True when the key names an end-user chat session (bare or `agent:<id>:`-prefixed). */
export function isEndUserChatSessionKey(sessionKey?: string | null): boolean {
  if (typeof sessionKey !== "string") {
    return false;
  }
  const seg = sessionKey.trim().toLowerCase().split(":");
  const marker = seg[0] === "agent" ? seg[2] : seg[0];
  return typeof marker === "string" && END_USER_SESSION_MARKERS.has(marker);
}

export function isRelayModelSwitch(message: string): boolean {
  return RELAY_MODEL_SWITCH.test(message);
}

export type ChatSendCommandAuth = {
  /** Value for `MsgContext.CommandAuthorized`. */
  commandAuthorized: boolean;
  /** Value for `MsgContext.CommandsDenied`: no allowlist may turn commands back on. */
  commandsDenied: boolean;
};

export function resolveChatSendCommandAuth(params: {
  /** Key as the caller sent it. */
  rawSessionKey?: string | null;
  /** Key after the gateway resolved it. */
  sessionKey?: string | null;
  /** `appUserId` on the request. */
  requestAppUserId?: string | null;
  /** `appUserId` already stored on the session. */
  storedAppUserId?: string | null;
  /** The message exactly as sent (trimmed), before any attachment text is added. */
  message: string;
  hasAttachments: boolean;
}): ChatSendCommandAuth {
  const endUser =
    isEndUserChatSessionKey(params.rawSessionKey) ||
    isEndUserChatSessionKey(params.sessionKey) ||
    Boolean(params.requestAppUserId?.trim()) ||
    Boolean(params.storedAppUserId?.trim());
  if (!endUser) {
    return { commandAuthorized: true, commandsDenied: false };
  }
  if (!params.hasAttachments && isRelayModelSwitch(params.message)) {
    return { commandAuthorized: true, commandsDenied: false };
  }
  return { commandAuthorized: false, commandsDenied: true };
}
