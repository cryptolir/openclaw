import type { RequestClient } from "@buape/carbon";
import type { ChunkMode } from "../../auto-reply/chunk.js";
import type { ReplyPayload } from "../../auto-reply/types.js";
import type { MarkdownTableMode } from "../../config/types.base.js";
import { convertMarkdownTables } from "../../markdown/tables.js";
import {
  isLocalMediaAccessError,
  sendMediaWithTextFallback,
} from "../../media/media-text-fallback.js";
import type { RuntimeEnv } from "../../runtime.js";
import { chunkDiscordTextWithMode } from "../chunk.js";
import { sendMessageDiscord, sendVoiceMessageDiscord } from "../send.js";

export async function deliverDiscordReply(params: {
  replies: ReplyPayload[];
  target: string;
  token: string;
  accountId?: string;
  rest?: RequestClient;
  runtime: RuntimeEnv;
  textLimit: number;
  maxLinesPerMessage?: number;
  replyToId?: string;
  tableMode?: MarkdownTableMode;
  chunkMode?: ChunkMode;
}) {
  const chunkLimit = Math.min(params.textLimit, 2000);
  for (const payload of params.replies) {
    const mediaList = payload.mediaUrls ?? (payload.mediaUrl ? [payload.mediaUrl] : []);
    const rawText = payload.text ?? "";
    const tableMode = params.tableMode ?? "code";
    const text = convertMarkdownTables(rawText, tableMode);
    if (!text && mediaList.length === 0) {
      continue;
    }
    const replyTo = params.replyToId?.trim() || undefined;

    const sendTextChunks = async (value: string) => {
      const mode = params.chunkMode ?? "length";
      const chunks = chunkDiscordTextWithMode(value, {
        maxChars: chunkLimit,
        maxLines: params.maxLinesPerMessage,
        chunkMode: mode,
      });
      if (!chunks.length && value) {
        chunks.push(value);
      }
      for (const chunk of chunks) {
        const trimmed = chunk.trim();
        if (!trimmed) {
          continue;
        }
        await sendMessageDiscord(params.target, trimmed, {
          token: params.token,
          rest: params.rest,
          accountId: params.accountId,
          replyTo,
        });
      }
    };
    const onMediaRefused = (_mediaUrl: string, err: unknown) => {
      params.runtime.error?.(`discord reply media skipped: ${String(err)}`);
    };
    const sendAttachment = async (caption: string, mediaUrl: string) => {
      await sendMessageDiscord(params.target, caption, {
        token: params.token,
        rest: params.rest,
        mediaUrl,
        accountId: params.accountId,
        replyTo,
      });
    };

    if (mediaList.length === 0) {
      await sendTextChunks(text);
      continue;
    }

    const firstMedia = mediaList[0];
    if (!firstMedia) {
      continue;
    }

    // Voice message path: audioAsVoice flag routes through sendVoiceMessageDiscord
    if (payload.audioAsVoice) {
      // A voice file that may not be sent does not lose the text of the reply.
      let voiceRefusal: unknown;
      try {
        await sendVoiceMessageDiscord(params.target, firstMedia, {
          token: params.token,
          rest: params.rest,
          accountId: params.accountId,
          replyTo,
        });
      } catch (err) {
        if (!isLocalMediaAccessError(err)) {
          throw err;
        }
        voiceRefusal = err;
        onMediaRefused(firstMedia, err);
      }
      // Voice messages cannot include text; send remaining text separately if present
      if (text.trim()) {
        await sendMessageDiscord(params.target, text, {
          token: params.token,
          rest: params.rest,
          accountId: params.accountId,
          replyTo,
        });
      } else if (voiceRefusal !== undefined && mediaList.length === 1) {
        throw voiceRefusal;
      }
      // Additional media items are sent as regular attachments (voice is single-file only)
      const extras = mediaList.slice(1);
      if (extras.length > 0) {
        await sendMediaWithTextFallback({
          mediaUrls: extras,
          text: "",
          sendMedia: sendAttachment,
          sendText: async () => {},
          onMediaRefused,
        });
      }
      continue;
    }

    await sendMediaWithTextFallback({
      mediaUrls: mediaList,
      text,
      sendMedia: sendAttachment,
      // A file that may not be sent does not lose the text of the reply.
      sendText: sendTextChunks,
      onMediaRefused,
    });
  }
}
