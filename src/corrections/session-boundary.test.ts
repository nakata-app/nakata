import { describe, expect, test } from "bun:test";
import type { ConversationMessage } from "../types/core.ts";
import { buildSessionLearningBatch, sessionLearningInputFromMessages } from "./session-learning.ts";

describe("session evidence boundary", () => {
  test("historical learning excludes generated system assistant and tool content", () => {
    const messages: ConversationMessage[] = [
      { type: "system", content: "SYSTEM PRIVATE INSTRUCTION" },
      { type: "assistant", content: "ASSISTANT GENERATED PREFERENCE", thinking: "PRIVATE THINKING" },
      { type: "tool_result", toolCallId: "tool-1", toolName: "Read", content: "TOOL RESULT PRIVATE DATA" },
      { type: "user", content: "Prefer tests before completion." },
      { type: "assistant", content: "Acknowledged." },
      { type: "user", content: "Keep code changes small and reviewable." },
    ];
    const input = sessionLearningInputFromMessages("history-1", "historical_session", messages, "project-a");
    expect(input).not.toBeNull();
    expect(input?.text).toBe("Prefer tests before completion.\n\nKeep code changes small and reviewable.");
    const batch = buildSessionLearningBatch("history", input ? [input] : []);
    expect(batch?.text).toContain("Prefer tests before completion.");
    expect(batch?.text).toContain("Keep code changes small and reviewable.");
    expect(batch?.text).not.toContain("SYSTEM PRIVATE INSTRUCTION");
    expect(batch?.text).not.toContain("ASSISTANT GENERATED PREFERENCE");
    expect(batch?.text).not.toContain("PRIVATE THINKING");
    expect(batch?.text).not.toContain("TOOL RESULT PRIVATE DATA");
  });

  test("imported learning uses the same user-only boundary", () => {
    const messages: ConversationMessage[] = [
      { type: "assistant", content: "Imported assistant-generated text." },
      { type: "tool_result", toolCallId: "tool-2", toolName: "Bash", content: "Imported tool output." },
      { type: "user", content: "Always verify before saying a task is complete." },
    ];
    const input = sessionLearningInputFromMessages("import-1", "imported_session", messages);
    expect(input?.text).toBe("Always verify before saying a task is complete.");
    expect(input?.source).toBe("imported_session");
    expect(input?.text).not.toContain("assistant-generated");
    expect(input?.text).not.toContain("tool output");
  });

  test("returns no learning input when a session contains no user-authored text", () => {
    const messages: ConversationMessage[] = [
      { type: "system", content: "System only." },
      { type: "assistant", content: "Assistant only." },
      { type: "tool_result", toolCallId: "tool-3", toolName: "Read", content: "Tool only." },
    ];
    expect(sessionLearningInputFromMessages("generated-only", "historical_session", messages)).toBeNull();
  });
});
