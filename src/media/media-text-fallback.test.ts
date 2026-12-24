import { describe, expect, it, vi } from "vitest";
import { LocalMediaAccessError } from "../web/media.js";
import { sendMediaWithTextFallback } from "./media-text-fallback.js";

function refusal() {
  return new LocalMediaAccessError("path-not-allowed", "not under an allowed directory");
}

describe("sendMediaWithTextFallback", () => {
  it("sends the text as caption of the first item and nothing else when all goes well", async () => {
    const sendMedia = vi.fn().mockResolvedValue(undefined);
    const sendText = vi.fn();

    await sendMediaWithTextFallback({
      mediaUrls: ["a.png", "b.png"],
      text: "hello",
      sendMedia,
      sendText,
    });

    expect(sendMedia.mock.calls).toEqual([
      ["hello", "a.png"],
      ["", "b.png"],
    ]);
    expect(sendText).not.toHaveBeenCalled();
  });

  it("sends the text alone when the only file may not be sent", async () => {
    const sendMedia = vi.fn().mockRejectedValue(refusal());
    const sendText = vi.fn().mockResolvedValue(undefined);
    const onMediaRefused = vi.fn();

    await sendMediaWithTextFallback({
      mediaUrls: ["/tmp/x.png"],
      text: "hello",
      sendMedia,
      sendText,
      onMediaRefused,
    });

    expect(sendText.mock.calls).toEqual([["hello"]]);
    expect(onMediaRefused).toHaveBeenCalledTimes(1);
  });

  it("moves the text to the next file when the first one may not be sent", async () => {
    const sendMedia = vi.fn().mockRejectedValueOnce(refusal()).mockResolvedValue(undefined);
    const sendText = vi.fn();

    await sendMediaWithTextFallback({
      mediaUrls: ["/tmp/x.png", "b.png"],
      text: "hello",
      sendMedia,
      sendText,
    });

    expect(sendMedia.mock.calls[1]).toEqual(["hello", "b.png"]);
    expect(sendText).not.toHaveBeenCalled();
  });

  it("matches a refusal raised by another copy of the media module", async () => {
    const foreign = Object.assign(new Error("not under an allowed directory"), {
      name: "LocalMediaAccessError",
      code: "path-not-allowed",
    });
    const sendText = vi.fn().mockResolvedValue(undefined);

    await sendMediaWithTextFallback({
      mediaUrls: ["/tmp/x.png"],
      text: "hello",
      sendMedia: vi.fn().mockRejectedValue(foreign),
      sendText,
    });

    expect(sendText).toHaveBeenCalledTimes(1);
  });

  it("throws the refusal when there is no text and nothing was sent", async () => {
    const sendText = vi.fn();

    await expect(
      sendMediaWithTextFallback({
        mediaUrls: ["/tmp/x.png"],
        text: "  ",
        sendMedia: vi.fn().mockRejectedValue(refusal()),
        sendText,
      }),
    ).rejects.toThrow(/not under an allowed directory/);
    expect(sendText).not.toHaveBeenCalled();
  });

  it("throws other errors at once and sends no fallback text", async () => {
    const sendText = vi.fn();

    await expect(
      sendMediaWithTextFallback({
        mediaUrls: ["a.png", "b.png"],
        text: "hello",
        sendMedia: vi.fn().mockRejectedValue(new Error("network down")),
        sendText,
      }),
    ).rejects.toThrow("network down");
    expect(sendText).not.toHaveBeenCalled();
  });
});
