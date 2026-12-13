import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureThread, readMessage, readThread, recordMessage, type LedgerMessage } from "./wire-message-ledger.ts";

function message(id: string, threadId: string): LedgerMessage {
  const now = Date.now();
  return {
    id,
    threadId,
    from: "peer-a",
    to: "peer-b",
    kind: "ask",
    text: "verify persistence boundaries",
    state: "created",
    retryCount: 0,
    createdAt: now,
    updatedAt: now,
  };
}

describe("wire message ledger path boundaries", () => {
  test("hashes path-like message and thread ids while preserving logical ids", () => {
    const home = mkdtempSync(join(tmpdir(), "wire-ledger-boundary-"));
    try {
      const messageId = "../../escape/message";
      const threadId = "../../escape/thread";
      recordMessage(message(messageId, threadId), home);
      ensureThread(threadId, "objective", "peer-a", ["peer-a", "peer-b"], home);

      expect(readMessage(messageId, home)?.id).toBe(messageId);
      expect(readThread(threadId, home)?.threadId).toBe(threadId);
      const messages = readdirSync(join(home, ".svelka", "wire-ledger", "messages"));
      const threads = readdirSync(join(home, ".svelka", "wire-ledger", "threads"));
      expect(messages).toHaveLength(1);
      expect(threads).toHaveLength(1);
      expect(messages[0]).toMatch(/^id-[a-f0-9]{64}\.json$/);
      expect(threads[0]).toMatch(/^id-[a-f0-9]{64}\.json$/);
      expect(existsSync(join(home, "escape", "message.json"))).toBe(false);
      expect(existsSync(join(home, "escape", "thread.json"))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("refuses a symlinked wire-ledger directory without touching its target", () => {
    const root = mkdtempSync(join(tmpdir(), "wire-ledger-symlink-dir-"));
    const home = join(root, "home");
    const outside = join(root, "outside");
    try {
      mkdirSync(join(home, ".svelka"), { recursive: true });
      mkdirSync(outside, { recursive: true });
      symlinkSync(outside, join(home, ".svelka", "wire-ledger"), "dir");

      expect(() => recordMessage(message("msg-1", "thread-1"), home)).toThrow(/wire ledger refuses symlink/);
      expect(readdirSync(outside)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("refuses a message-file symlink introduced after normal store creation", () => {
    const root = mkdtempSync(join(tmpdir(), "wire-ledger-symlink-file-"));
    const outside = join(root, "outside.json");
    try {
      recordMessage(message("msg-2", "thread-2"), root);
      const path = join(root, ".svelka", "wire-ledger", "messages", "msg-2.json");
      unlinkSync(path);
      writeFileSync(outside, "sentinel\n", "utf8");
      symlinkSync(outside, path);

      expect(() => recordMessage(message("msg-2", "thread-2"), root)).toThrow(/wire ledger refuses symlink/);
      expect(readFileSync(outside, "utf8")).toBe("sentinel\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
