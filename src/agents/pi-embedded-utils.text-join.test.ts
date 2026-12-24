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
});
