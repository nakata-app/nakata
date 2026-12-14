import { expect, test } from "bun:test";
import type { LLMProvider } from "../provider/provider.ts";
import {
  expectedSessionRewriteFingerprint,
  sessionTranscriptFingerprint,
} from "../session/rewrite-guard.ts";
import type { ConversationMessage } from "../types/core.ts";
import { compactAnchored } from "./compaction-enhanced.ts";

test("anchored compaction carries its durable rewrite-base fingerprint", async () => {
  const base: ConversationMessage[] = [
    { type: "user", content: "Keep the change focused." },
    { type: "assistant", content: "Acknowledged." },
  ];

  // keepRecent keeps this on the provider-free fast path; the regression is about
  // provenance propagation, not summary-model behavior.
  const result = await compactAnchored(
    base,
    {} as LLMProvider,
    "unused-model",
    { keepRecent: 6 },
  );

  expect(expectedSessionRewriteFingerprint(result.messages)).toBe(
    sessionTranscriptFingerprint(base),
  );
});

test("truncateMiddle never splits a line mid-way (context budget trim)", async () => {
  const { fitContextBudget } = await import("./compaction.ts");
  // A large tool_result must be truncated; assert every surviving line is whole.
  const lines = Array.from({ length: 500 }, (_, i) => `line-${i}-${"x".repeat(20)}`);
  const content = lines.join("\n");
  const messages: ConversationMessage[] = [
    { type: "assistant", content: "calling tool", toolCalls: [{ id: "tc1", type: "function", function: { name: "read", arguments: "{}" } }] },
    { type: "tool_result", content, callId: "tc1", toolName: "read" },
    { type: "assistant", content: "latest turn" },
  ] as unknown as ConversationMessage[];
  const { messages: out } = fitContextBudget(messages, 300);
  const text = String(out.find((m) => m.type === "tool_result")?.content ?? "");
  expect(text.length).toBeLessThan(content.length);
  const noteRe = /^…\[(context budget: )?truncated \d+ chars\]…$/;
  for (const line of text.split("\n")) {
    if (line === "" || noteRe.test(line)) continue;
    expect(lines).toContain(line);
  }
});
