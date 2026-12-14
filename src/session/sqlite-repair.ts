import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { sanitizeToolPairing } from "../provider/message-sanitize.ts";
import type { ConversationMessage } from "../types/core.ts";
import { isValidSessionId } from "./jsonl-store.ts";
import type { PersistedMessage } from "./types.ts";

function serializedMetadata(message: PersistedMessage): string | null {
  return message.metadata ? JSON.stringify(message.metadata) : null;
}

function serializedImages(message: PersistedMessage): string | null {
  return message.type === "user" && message.images !== undefined
    ? JSON.stringify(message.images)
    : null;
}

function serializedThinking(message: PersistedMessage): string | null {
  return message.type === "assistant" && typeof message.thinking === "string"
    ? message.thinking
    : null;
}

/**
 * Persist the provider-neutral pairing repair for a SQLite session while keeping
 * the original durable metadata. `before` comes from sqlite-store.readSession,
 * which also guarantees legacy schema migrations have already run.
 */
export function repairSqliteSession(
  id: string,
  cwd: string,
  home: string,
  before: PersistedMessage[],
): { removed: number } {
  if (!isValidSessionId(id) || before.length === 0) return { removed: 0 };

  const after = sanitizeToolPairing(before as ConversationMessage[]) as PersistedMessage[];
  const changed = after.length !== before.length
    || after.some((message, index) => JSON.stringify(message) !== JSON.stringify(before[index]));
  if (!changed) return { removed: 0 };

  const dbPath = join(home, ".svelka", "sessions.db");
  if (!existsSync(dbPath)) return { removed: 0 };
  const db = new Database(dbPath);
  try {
    db.run("PRAGMA busy_timeout = 5000");
    db.run("PRAGMA foreign_keys = ON");
    const owned = db.query("SELECT 1 FROM sessions WHERE id = ? AND cwd = ?").get(id, cwd);
    if (!owned) return { removed: 0 };

    db.run("BEGIN IMMEDIATE");
    try {
      db.run("DELETE FROM messages WHERE session_id = ?", [id]);
      const insert = db.prepare(
        `INSERT INTO messages (
          session_id, type, content, tool_calls, tool_call_id, tool_name,
          is_error, timestamp, metadata, images, thinking
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const message of after) {
        insert.run(
          id,
          message.type,
          message.content,
          message.type === "assistant" && message.toolCalls ? JSON.stringify(message.toolCalls) : null,
          message.type === "tool_result" ? message.toolCallId : null,
          message.type === "tool_result" ? message.toolName : null,
          message.type === "tool_result" && message.isError ? 1 : 0,
          message.timestamp,
          serializedMetadata(message),
          serializedImages(message),
          serializedThinking(message),
        );
      }
      db.run("COMMIT");
    } catch (error) {
      db.run("ROLLBACK");
      throw error;
    }
  } finally {
    db.close();
  }

  return { removed: before.length - after.length };
}
