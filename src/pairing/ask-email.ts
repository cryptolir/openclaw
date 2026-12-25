import fs from "node:fs";
import path from "node:path";
import { buildPairingReply } from "./pairing-messages.js";
import {
  resolveCredentialsDir,
  safeChannelKey,
  upsertChannelPairingRequest,
  type PairingChannel,
} from "./pairing-store.js";

/**
 * AgentGlob: on an Agent whose Subscriber list the dashboard keeps, a stranger is asked for their email instead of
 * getting a pairing code. An owner or admin sees both in the dashboard and approves or declines there.
 *
 * The dashboard says so by touching `<credentials>/<channel>-ask-email` each time it collects who waits (every
 * 10 minutes). A mark that is not renewed stops counting by itself: nobody would see the email then, so strangers get the code.
 */
const MARK_MS = 2 * 60 * 60 * 1000;

export const ASK_EMAIL_REPLY =
  "This Agent answers only people who are invited. To ask for an invitation, reply here with your email address. The owner then decides.";
export const EMAIL_THANKS_REPLY =
  "Thank you. The owner will see your request. If they say yes, you get an email with your invitation.";

async function asksForEmail(channel: PairingChannel, env: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    const mark = path.join(resolveCredentialsDir(env), `${safeChannelKey(channel)}-ask-email`);
    return Date.now() - (await fs.promises.stat(mark)).mtimeMs < MARK_MS;
  } catch {
    return false;
  }
}

/** Only the address, not the marks around it. The same in the dashboard (`lib/access-requests.ts`). */
const EMAIL =
  /(?<![\p{L}\p{N}.%+@-])[a-z0-9][a-z0-9._%+'-]*@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?![\p{L}\p{N}@-])/giu;

/** The one email address in a message, or undefined. Slack writes it as `<mailto:a@b.co|a@b.co>`. */
export function emailInMessage(text: string | undefined): string | undefined {
  const found = (text ?? "")
    .slice(0, 2000)
    .replace(/mailto:/gi, "")
    .match(EMAIL);
  const emails = new Set(found?.map((e) => e.toLowerCase()));
  const [email] = emails;
  return emails.size === 1 && email.length <= 254 ? email : undefined;
}

/**
 * Someone who is not let in wrote a direct message on a channel with DM policy "pairing". Keeps the request and
 * returns what to answer; null = nothing. Of the message only an email address is kept, and only when it was asked for.
 */
export async function notePairingStranger(params: {
  channel: PairingChannel;
  id: string;
  accountId?: string;
  meta: Record<string, string | undefined>;
  text: string | undefined;
  idLine: string;
  widgetUrl?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<{ created: boolean; reply: string | null }> {
  const { channel, id, accountId, meta, idLine, widgetUrl, env = process.env } = params;
  const asks = await asksForEmail(channel, env);
  const email = asks ? emailInMessage(params.text) : undefined;
  const { code, created, emailIsNew } = await upsertChannelPairingRequest({
    channel,
    id,
    accountId,
    meta: { ...meta, email },
    env,
  });
  if (asks) {
    return { created, reply: emailIsNew ? EMAIL_THANKS_REPLY : created ? ASK_EMAIL_REPLY : null };
  }
  return {
    created,
    reply: created ? buildPairingReply({ channel, idLine, code, widgetUrl }) : null,
  };
}
