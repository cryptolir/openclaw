/**
 * Who may run chat commands through `chat.send`.
 *
 * `chat.send` is used by two kinds of caller:
 *  - an operator (Control UI, CLI, an operator dashboard chat): the text is the
 *    operator's own, so slash commands and inline directives are honoured;
 *  - a relay that forwards end-user text (public web chat, per-user app chat,
 *    member threads, Grid messages written by another Agent): the text is not
 *    the operator's, so it gets no commands.
 *
 * The relay marks its sessions by key shape. Anything that looks like one of
 * those shapes, or carries an app user id, is treated as end-user text.
 */

import { isEndUserChatSessionKey } from "../sessions/end-user-session-key.js";

export { isEndUserChatSessionKey };

/**
 * The one command a relay may still send on an end-user session: a bare model
 * switch that is the whole message, `/model <model id>`. The relay sends it on
 * the user's behalf before the user's text. Nothing is stripped first, so a
 * prefix does not match. A model id is letters, digits and `. _ - / :`; an
 * `@profile` suffix is not accepted.
 */
const RELAY_MODEL_SWITCH = /^\/model ([A-Za-z0-9][A-Za-z0-9._:/-]*)$/;

/** `/model status` and `/model list` report the model list and login state; they are not a switch. */
const MODEL_REPORT_WORDS: ReadonlySet<string> = new Set(["status", "list"]);

export function isRelayModelSwitch(message: string): boolean {
  const modelId = RELAY_MODEL_SWITCH.exec(message)?.[1];
  return modelId !== undefined && !MODEL_REPORT_WORDS.has(modelId.toLowerCase());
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
