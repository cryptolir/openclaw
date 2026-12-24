import type { AssistantMessage } from "@mariozechner/pi-ai";
import { describe, expect, it } from "vitest";
import { extractAssistantText } from "./pi-embedded-utils.js";

type Content = AssistantMessage["content"];

function makeAssistantMessage(content: Content): AssistantMessage {
  return {
    role: "assistant",
    api: "responses",
    provider: "openai",
    model: "gpt-5",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 0,
    content,
  };
}

const text = (value: string) => ({ type: "text" as const, text: value });
const thinking = (value: string) => ({ type: "thinking" as const, thinking: value });
const toolCall = () => ({
  type: "toolCall" as const,
  id: "call_1",
  name: "read",
  arguments: { path: "notes.txt" },
});

describe("extractAssistantText joins", () => {
  it("joins text split by a thinking block with no line break", () => {
    const msg = makeAssistantMessage([
      text("Hi, this"),
      thinking("how to greet"),
      text(" is the support desk."),
    ]);
    expect(extractAssistantText(msg)).toBe("Hi, this is the support desk.");
  });

  it("keeps the space when it sits at the end of the first piece", () => {
    const msg = makeAssistantMessage([text("Hi, this "), thinking("x"), text("is the desk.")]);
    expect(extractAssistantText(msg)).toBe("Hi, this is the desk.");
  });

  it("adds nothing when a word is split by a thinking block", () => {
    const msg = makeAssistantMessage([text("Agent"), thinking("x"), text("Glob support")]);
    expect(extractAssistantText(msg)).toBe("AgentGlob support");
  });

  it("keeps a line break the text itself carries", () => {
    const msg = makeAssistantMessage([text("First line."), thinking("x"), text("\nSecond line.")]);
    expect(extractAssistantText(msg)).toBe("First line.\nSecond line.");
  });

  it("treats several thinking blocks in a row as one gap", () => {
    const msg = makeAssistantMessage([text("One"), thinking("a"), thinking("b"), text(" two")]);
    expect(extractAssistantText(msg)).toBe("One two");
  });

  it("ignores leading thinking and trims the ends", () => {
    const msg = makeAssistantMessage([
      thinking("plan"),
      text("  Hello"),
      thinking("x"),
      text("! "),
    ]);
    expect(extractAssistantText(msg)).toBe("Hello!");
  });

  it("still joins with a newline when a tool call separates the text", () => {
    const msg = makeAssistantMessage([text("Let me check."), toolCall(), text("Found it.")]);
    expect(extractAssistantText(msg)).toBe("Let me check.\nFound it.");
  });

  it("still joins with a newline when a tool call and thinking separate the text", () => {
    const before = makeAssistantMessage([text("A"), thinking("x"), toolCall(), text(" B")]);
    expect(extractAssistantText(before)).toBe("A\nB");
    const after = makeAssistantMessage([text("A"), toolCall(), thinking("x"), text(" B")]);
    expect(extractAssistantText(after)).toBe("A\nB");
  });

  it("still joins adjacent text blocks with a newline", () => {
    const msg = makeAssistantMessage([text("Line one"), text("Line two")]);
    expect(extractAssistantText(msg)).toBe("Line one\nLine two");
  });
  it("puts a media line on its own line after a sentence", () => {
    const msg = makeAssistantMessage([text("Done."), thinking("x"), text("MEDIA:./x.png")]);
    expect(extractAssistantText(msg)).toBe("Done.\nMEDIA:./x.png");
  });

  it("puts a media line on its own line when the text before has no sentence end", () => {
    const msg = makeAssistantMessage([text("Here it is"), thinking("x"), text("MEDIA:./x.png")]);
    expect(extractAssistantText(msg)).toBe("Here it is\nMEDIA:./x.png");
  });

  it("puts a reply tag or a reply token on its own line", () => {
    const tag = makeAssistantMessage([
      text("Voice note"),
      thinking("x"),
      text("[[audio_as_voice]]"),
    ]);
    expect(extractAssistantText(tag)).toBe("Voice note\n[[audio_as_voice]]");
    const silent = makeAssistantMessage([text("Nothing to add"), thinking("x"), text("NO_REPLY")]);
    expect(extractAssistantText(silent)).toBe("Nothing to add\nNO_REPLY");
    const heartbeat = makeAssistantMessage([text("All good"), thinking("x"), text("HEARTBEAT_OK")]);
    expect(extractAssistantText(heartbeat)).toBe("All good\nHEARTBEAT_OK");
  });

  it("does not glue two sentences split by a thinking block", () => {
    const msg = makeAssistantMessage([
      text("Let me check."),
      thinking("x"),
      text("The answer is 4."),
    ]);
    expect(extractAssistantText(msg)).toBe("Let me check.\nThe answer is 4.");
  });

  it("keeps a paragraph break carried by a whitespace-only block", () => {
    const msg = makeAssistantMessage([
      text("Para one."),
      thinking("a"),
      text("\n\n"),
      thinking("b"),
      text("Para two."),
    ]);
    expect(extractAssistantText(msg)).toBe("Para one.\n\nPara two.");
  });

  it("keeps a space carried by a whitespace-only block", () => {
    const msg = makeAssistantMessage([text("Hi"), thinking("x"), text(" "), text("there")]);
    expect(extractAssistantText(msg)).toBe("Hi there");
  });

  it("joins a sentence cut mid-way with nothing but its own space", () => {
    const msg = makeAssistantMessage([
      text("Hi, this "),
      thinking("x"),
      text("is AgentGlob support"),
    ]);
    expect(extractAssistantText(msg)).toBe("Hi, this is AgentGlob support");
  });
});
