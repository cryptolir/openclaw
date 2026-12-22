import { realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { OpenClawConfig } from "openclaw/plugin-sdk";
import { MAX_FILE_BYTES, sendFile, sendText, uploadFile } from "./router-api.js";
import { getWhatsAppCloudRuntime } from "./runtime.js";
import type { WhatsAppCloudAccount } from "./settings.js";

export const TEXT_LIMIT = 4000;
const CAPTION_LIMIT = 1024;

/** Markdown to WhatsApp's own marks. Code stays as it is. */
export function toWhatsAppText(markdown: string): string {
  return markdown
    .split(/(```[\s\S]*?```|`[^`\n]+`)/)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part
            .replace(/^#{1,6}\s+(.+)$/gm, (_, title: string) => `**${title.replaceAll("**", "")}**`)
            .replace(/\*\*(.+?)\*\*/g, "*$1*")
            .replace(/__(.+?)__/g, "*$1*")
            .replace(/~~(.+?)~~/g, "~$1~"),
    )
    .join("");
}

/** Text as one or more messages. Returns the last message id. */
export async function deliverText(
  account: WhatsAppCloudAccount,
  to: string,
  text: string,
  replyTo?: string,
): Promise<string> {
  const core = getWhatsAppCloudRuntime().channel.text;
  const plain = core.convertMarkdownTables(text, "bullets");
  let messageId = "";
  let quote = replyTo;
  for (const chunk of core.chunkMarkdownText(plain, TEXT_LIMIT)) {
    if (!chunk.trim()) {
      continue;
    }
    messageId = await sendText(account, to, toWhatsAppText(chunk), quote);
    quote = undefined;
  }
  return messageId;
}

/** The folder the model works in, found the way OpenClaw finds it. */
export function workspaceOf(cfg: OpenClawConfig, agentId?: string): string {
  const agents = cfg.agents?.list ?? [];
  const defaultId = (agents.find((agent) => agent.default) ?? agents[0])?.id ?? "main";
  const id = agentId ?? defaultId;
  const stateDir = getWhatsAppCloudRuntime().state.resolveStateDir();
  const configured =
    agents.find((agent) => agent.id === id)?.workspace?.trim() ||
    (id === defaultId ? cfg.agents?.defaults?.workspace?.trim() : "");
  return configured
    ? path.resolve(configured.replace(/^~(?=\/|$)/, os.homedir()))
    : path.join(stateDir, id === defaultId ? "workspace" : `workspace-${id}`);
}

/** The model names its files from its workspace (MEDIA:./report.pdf), not from the gateway's folder. */
export function fromWorkspace(source: string, workspace: string): string {
  const file = source.replace(/^\s*MEDIA\s*:\s*/i, "").trim();
  return /^([a-z][a-z0-9+.-]*:|~|\/)/i.test(file) ? file : path.join(workspace, file);
}

/**
 * Where a file may come from. Much narrower than OpenClaw's own list, which also holds the Agent's
 * keys, everyone's conversations (agents/) and the files other people sent (media/inbound). Someone
 * who writes to the number could talk the model into sending those.
 */
const sendableRoots = (workspace: string): string[] => {
  const media = path.join(getWhatsAppCloudRuntime().state.resolveStateDir(), "media");
  return [workspace, os.tmpdir(), path.join(media, "outbound"), path.join(media, "browser")];
};

/** OpenClaw's own temp folder holds its logs. */
async function refuseLogs(source: string): Promise<void> {
  const file = source.startsWith("file:") ? fileURLToPath(source) : source;
  if (/^https?:/i.test(file)) {
    return;
  }
  const real = (p: string) => realpath(p).catch(() => path.resolve(p));
  const first = path.relative(await real(os.tmpdir()), await real(file)).split(path.sep)[0] ?? "";
  if (first.startsWith("openclaw")) {
    throw new Error("this file can't be sent");
  }
}

/**
 * One file, with its text as the caption when WhatsApp can show it there. `rest` is the text that
 * didn't fit: the caller sends it after the file, so a file that fails never repeats the text.
 */
export async function deliverFile(
  account: WhatsAppCloudAccount,
  to: string,
  source: string,
  text: string,
  opts: { workspace: string; replyTo?: string },
): Promise<{ messageId: string; rest: string }> {
  const file = fromWorkspace(source, opts.workspace);
  await refuseLogs(file);
  // Web addresses are never read from a private network.
  const loaded = await getWhatsAppCloudRuntime().media.loadWebMedia(file, MAX_FILE_BYTES, {
    localRoots: sendableRoots(opts.workspace),
  });
  const uploaded = await uploadFile(account, loaded);
  const caption = toWhatsAppText(text.trim());
  const fits = uploaded.kind !== "audio" && caption.length <= CAPTION_LIMIT;
  const messageId = await sendFile(
    account,
    to,
    uploaded,
    fits ? caption || undefined : undefined,
    opts.replyTo,
  );
  return { messageId, rest: fits ? "" : text };
}
