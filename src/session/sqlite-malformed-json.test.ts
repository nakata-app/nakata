import { Database } from "bun:sqlite";
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendMessage, createSession, readSession } from "./sqlite-store.ts";

const home = mkdtempSync(join(tmpdir(), "svelka-sqlite-malformed-json-"));

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("SQLite malformed optional JSON recovery", () => {
  it("strips malformed rich fields without making the transcript unreadable", () => {
    const cwd = "/workspace/sqlite-malformed-rich-fields";
    const session = createSession(cwd, home);
    appendMessage(
      session,
      {
        type: "assistant",
        content: "keep assistant content",
        toolCalls: [{ id: "call-1", name: "shell", input: { command: "echo ok" } }],
      },
      { source: "valid-metadata" },
    );
    appendMessage(session, { type: "user", content: "keep user content" }, { source: "valid-user-metadata" });

    const db = new Database(join(home, ".svelka", "sessions.db"));
    try {
      db.run(
        "UPDATE messages SET tool_calls = ?, metadata = ? WHERE session_id = ? AND type = 'assistant'",
        ["{not-json", "{not-json", session.id],
      );
      // Syntactically valid JSON with the wrong metadata shape is also unsafe as
      // persisted metadata; fail closed by omitting it rather than casting it.
      db.run(
        "UPDATE messages SET metadata = ? WHERE session_id = ? AND type = 'user'",
        ["[]", session.id],
      );
    } finally {
      db.close();
    }

    const messages = readSession(session.id, cwd, home);
    expect(messages.map((message) => message.content)).toEqual([
      "keep assistant content",
      "keep user content",
    ]);
    expect(messages[0]?.type).toBe("assistant");
    if (messages[0]?.type === "assistant") {
      expect(messages[0].toolCalls).toBeUndefined();
      expect(messages[0].metadata).toBeUndefined();
    }
    expect(messages[1]?.metadata).toBeUndefined();
  });
});
