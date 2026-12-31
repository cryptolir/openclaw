import { chunkTextWithMode, resolveChunkMode } from "../../auto-reply/chunk.js";
import type { ReplyPayload } from "../../auto-reply/types.js";
import { loadConfig } from "../../config/config.js";
import { resolveMarkdownTableMode } from "../../config/markdown-tables.js";
import { convertMarkdownTables } from "../../markdown/tables.js";
import { sendMediaWithTextFallback } from "../../media/media-text-fallback.js";
import type { RuntimeEnv } from "../../runtime.js";
import type { createIMessageRpcClient } from "../client.js";
import { sendMessageIMessage } from "../send.js";

type SentMessageCache = {
  remember: (scope: string, text: string) => void;
};

export async function deliverReplies(params: {
  replies: ReplyPayload[];
  target: string;
  client: Awaited<ReturnType<typeof createIMessageRpcClient>>;
  accountId?: string;
  runtime: RuntimeEnv;
  maxBytes: number;
  textLimit: number;
  sentMessageCache?: SentMessageCache;
}) {
  const { replies, target, client, runtime, maxBytes, textLimit, accountId, sentMessageCache } =
    params;
  const scope = `${accountId ?? ""}:${target}`;
  const cfg = loadConfig();
  const tableMode = resolveMarkdownTableMode({
    cfg,
    channel: "imessage",
    accountId,
  });
  const chunkMode = resolveChunkMode(cfg, "imessage", accountId);
  for (const payload of replies) {
    const mediaList = payload.mediaUrls ?? (payload.mediaUrl ? [payload.mediaUrl] : []);
    const rawText = payload.text ?? "";
    const text = convertMarkdownTables(rawText, tableMode);
    if (!text && mediaList.length === 0) {
      continue;
    }
    if (mediaList.length === 0) {
      sentMessageCache?.remember(scope, text);
      for (const chunk of chunkTextWithMode(text, textLimit, chunkMode)) {
        await sendMessageIMessage(target, chunk, {
          maxBytes,
          client,
          accountId,
          replyToId: payload.replyToId,
        });
        sentMessageCache?.remember(scope, chunk);
      }
    } else {
      await sendMediaWithTextFallback({
        mediaUrls: mediaList,
        text,
        sendMedia: async (caption, url) => {
          await sendMessageIMessage(target, caption, {
            mediaUrl: url,
            maxBytes,
            client,
            accountId,
            replyToId: payload.replyToId,
          });
          if (caption) {
            sentMessageCache?.remember(scope, caption);
          }
        },
        // A file that may not be sent does not lose the text of the reply.
        sendText: async (fallbackText) => {
          sentMessageCache?.remember(scope, fallbackText);
          for (const chunk of chunkTextWithMode(fallbackText, textLimit, chunkMode)) {
            await sendMessageIMessage(target, chunk, {
              maxBytes,
              client,
              accountId,
              replyToId: payload.replyToId,
            });
            sentMessageCache?.remember(scope, chunk);
          }
        },
        onMediaRefused: (_url, err) => {
          runtime.error?.(`imessage reply media skipped: ${String(err)}`);
        },
      });
    }
    runtime.log?.(`imessage: delivered reply to ${target}`);
  }
}
