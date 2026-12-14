import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendMessage,
  createSession,
  forkSessionAt,
  readSession,
  rewriteSession,
} from "./sqlite-store.ts";

const image = { mediaType: "image/png", data: "ZmFrZS1pbWFnZQ==" } as const;

describe("SQLite rich message parity", () => {
  test("append rewrite and fork preserve user images and assistant thinking", () => {
    const home = mkdtempSync(join(tmpdir(), "svelka-sqlite-rich-"));
    const cwd = "/workspace/sqlite-rich-fields";
    try {
      const session = createSession(cwd, home);
      appendMessage(session, { type: "user", content: "inspect this", images: [image] });
      appendMessage(session, { type: "assistant", content: "done", thinking: "reasoning context" });
      appendMessage(session, { type: "tool_result", toolCallId: "screenshot-1", toolName: "ComputerScreenshot", content: "window captured", images: [image] });

      const before = readSession(session.id, cwd, home);
      expect(before[0]?.type).toBe("user");
      if (before[0]?.type === "user") expect(before[0].images).toEqual([image]);
      expect(before[1]?.type).toBe("assistant");
      if (before[1]?.type === "assistant") expect(before[1].thinking).toBe("reasoning context");
      expect(before[2]?.type).toBe("tool_result");
      if (before[2]?.type === "tool_result") expect(before[2].images).toEqual([image]);

      rewriteSession(session, before);
      const after = readSession(session.id, cwd, home);
      if (after[0]?.type === "user") expect(after[0].images).toEqual([image]);
      if (after[1]?.type === "assistant") expect(after[1].thinking).toBe("reasoning context");
      if (after[2]?.type === "tool_result") expect(after[2].images).toEqual([image]);

      const fork = forkSessionAt(session.id, 1, cwd, home);
      const forked = readSession(fork.id, cwd, home);
      expect(forked).toHaveLength(2);
      if (forked[0]?.type === "user") expect(forked[0].images).toEqual([image]);
      if (forked[1]?.type === "assistant") expect(forked[1].thinking).toBe("reasoning context");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("upgrades a legacy messages table before writing rich fields", () => {
    const home = mkdtempSync(join(tmpdir(), "svelka-sqlite-rich-legacy-"));
    const storeDir = join(home, ".svelka");
    mkdirSync(storeDir, { recursive: true });
    const db = new Database(join(storeDir, "sessions.db"));
    try {
      db.run(`CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        cwd TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        first_user_line TEXT
      )`);
      db.run(`CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        type TEXT NOT NULL,
        content TEXT NOT NULL,
        tool_calls TEXT,
        tool_call_id TEXT,
        tool_name TEXT,
        is_error INTEGER DEFAULT 0,
        timestamp TEXT NOT NULL DEFAULT (datetime('now')),
        metadata TEXT
      )`);
    } finally {
      db.close();
    }

    try {
      const cwd = "/workspace/sqlite-rich-legacy";
      const session = createSession(cwd, home);
      appendMessage(session, { type: "user", content: "image", images: [image] });
      appendMessage(session, { type: "assistant", content: "answer", thinking: "legacy upgrade thinking" });
      const messages = readSession(session.id, cwd, home);
      if (messages[0]?.type === "user") expect(messages[0].images).toEqual([image]);
      if (messages[1]?.type === "assistant") expect(messages[1].thinking).toBe("legacy upgrade thinking");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
