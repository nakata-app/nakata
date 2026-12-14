import { expect, test } from "bun:test";
import { toAnthropicMessages } from "./anthropic.ts";
import { toOpenAIMessages } from "./openai.ts";
import type { ConversationMessage } from "../types/core.ts";

const messages: ConversationMessage[] = [
  { type: "assistant", content: "", toolCalls: [{ id: "screenshot-call", name: "ComputerScreenshot", input: { app: "Calculator", windowId: "w-1" } }] },
  { type: "tool_result", toolCallId: "screenshot-call", toolName: "ComputerScreenshot", content: "PNG attached", images: [{ mediaType: "image/png", data: "aGVsbG8=" }] },
];

test("OpenAI-compatible chat receives screenshot pixels after the paired tool result", () => {
  const wire = toOpenAIMessages(messages);
  const visual = wire.find((item) => item.role === "user" && Array.isArray(item.content));
  expect(visual).toBeDefined();
  const parts = (visual?.content ?? []) as Array<{ type: string; image_url?: { url?: string } }>;
  expect(parts.some((part) => part.type === "image_url" && part.image_url?.url === "data:image/png;base64,aGVsbG8=")).toBe(true);
});

test("Anthropic receives screenshot image blocks in the tool-result user turn", () => {
  const wire = toAnthropicMessages(messages);
  const visual = wire.find((item) => item.role === "user" && Array.isArray(item.content));
  expect(visual).toBeDefined();
  const parts = visual?.content as Array<{ type: string }>;
  expect(parts.some((part) => part.type === "tool_result")).toBe(true);
  expect(parts.some((part) => part.type === "image")).toBe(true);
});


test("OpenAI keeps parallel tool replies contiguous before attaching screenshot pixels", () => {
  const parallel: ConversationMessage[] = [
    {
      type: "assistant",
      content: "",
      toolCalls: [
        { id: "screen-a", name: "ComputerScreenshot", input: { app: "Calculator", windowId: "w-1" } },
        { id: "read-b", name: "ComputerGet", input: { ref: "@s1:e2" } },
      ],
    },
    { type: "tool_result", toolCallId: "screen-a", toolName: "ComputerScreenshot", content: "Screenshot captured", images: [{ mediaType: "image/png", data: "aGVsbG8=" }] },
    { type: "tool_result", toolCallId: "read-b", toolName: "ComputerGet", content: "Value is 4" },
  ];
  const wire = toOpenAIMessages(parallel);
  const toolIndexes = wire.flatMap((message, index) => message.role === "tool" ? [index] : []);
  const visualIndex = wire.findIndex((message) => message.role === "user" && Array.isArray(message.content));
  expect(toolIndexes).toHaveLength(2);
  expect(toolIndexes[1]).toBe(toolIndexes[0]! + 1);
  expect(visualIndex).toBe(toolIndexes[1]! + 1);
});
