import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repairSqliteSession } from "./sqlite-repair.ts";
import { appendMessage, createSession, readSession } from "./sqlite-store.ts";

describe("SQLite session repair parity", () => {
  test("persists tool pairing repair without losing rich metadata", () => {
    const home = mkdtempSync(join(tmpdir(), "sqlite-repair-parity-"));
    const cwd = "/workspace/sqlite-repair";
    try {
      const session = createSession(cwd, home);
      appendMessage(session, {
        type: "user",
        content: "inspect image",
        images: [{ mediaType: "image/png", data: "ZmFrZQ==" }],
      }, { origin: "user-meta" });
      appendMessage(session, {
        type: "assistant",
        content: "running tools",
        thinking: "private reasoning context",
        toolCalls: [
          { id: "good", name: "shell", input: { command: "echo ok" } },
          { id: "dangling", name: "shell", input: { command: "echo missing" } },
        ],
      }, { origin: "assistant-meta" });
      appendMessage(session, {
        type: "tool_result",
        toolCallId: "good",
        toolName: "shell",
        content: "ok",
      }, { origin: "result-meta" });
      appendMessage(session, {
        type: "tool_result",
        toolCallId: "orphan",
        toolName: "shell",
        content: "must be removed",
      }, { origin: "orphan-meta" });

      const before = readSession(session.id, cwd, home);
      const keptTimestamps = before.slice(0, 3).map((message) => message.timestamp);
      const repaired = repairSqliteSession(session.id, cwd, home, before);
      expect(repaired.removed).toBe(1);

      const after = readSession(session.id, cwd, home);
      expect(after).toHaveLength(3);
      expect(after.map((message) => message.timestamp)).toEqual(keptTimestamps);
      expect(after[0]?.metadata).toEqual({ origin: "user-meta" });
      if (after[0]?.type === "user") {
        expect(after[0].images).toEqual([{ mediaType: "image/png", data: "ZmFrZQ==" }]);
      }
      expect(after[1]?.metadata).toEqual({ origin: "assistant-meta" });
      if (after[1]?.type === "assistant") {
        expect(after[1].thinking).toBe("private reasoning context");
        expect(after[1].toolCalls?.map((call) => call.id)).toEqual(["good"]);
      }
      expect(after[2]?.metadata).toEqual({ origin: "result-meta" });
      expect(after[2]?.type).toBe("tool_result");
      expect(repairSqliteSession(session.id, cwd, home, after)).toEqual({ removed: 0 });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
