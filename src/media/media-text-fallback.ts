/**
 * True for a refusal to read a local media file (`LocalMediaAccessError` of
 * the web media loader). Matched by name and code, not by class, so an error
 * from another copy of that module (a plugin bundle) is matched too.
 */
export function isLocalMediaAccessError(err: unknown): err is Error & { code: string } {
  return (
    err instanceof Error &&
    err.name === "LocalMediaAccessError" &&
    typeof (err as { code?: unknown }).code === "string"
  );
}

/**
 * Sends a reply's media items, with the text as caption on the first item that
 * goes out.
 *
 * When a local file may not be sent (outside the allowed folders, missing, not
 * a file), that item is skipped and the reply still goes out: the text moves
 * to the next item, or is sent alone when no item is left. Other errors are
 * thrown as before. With no text and nothing sent, the refusal is thrown so
 * the caller still reports it.
 */
export async function sendMediaWithTextFallback(params: {
  mediaUrls: readonly string[];
  text: string;
  sendMedia: (caption: string, mediaUrl: string) => Promise<void>;
  sendText: (text: string) => Promise<void>;
  onMediaRefused?: (mediaUrl: string, err: unknown) => void;
}): Promise<void> {
  let pendingText = params.text;
  let sentAny = false;
  let refusal: unknown;
  for (const mediaUrl of params.mediaUrls) {
    try {
      await params.sendMedia(pendingText, mediaUrl);
      pendingText = "";
      sentAny = true;
    } catch (err) {
      if (!isLocalMediaAccessError(err)) {
        throw err;
      }
      refusal = err;
      params.onMediaRefused?.(mediaUrl, err);
    }
  }
  if (refusal === undefined) {
    return;
  }
  if (pendingText.trim()) {
    await params.sendText(pendingText);
    return;
  }
  if (!sentAny) {
    throw refusal;
  }
}
