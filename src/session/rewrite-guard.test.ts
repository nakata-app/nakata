import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConversationMessage } from "../types/core.ts";
import { markSessionRewriteBase } from "./rewrite-guard.ts";
import { appendMessage, createSession, readSession, rewriteSession } from "./store.ts";

describe("session compaction rewrite CAS", () => {
  test("a stale compacted snapshot cannot overwrite a newer append", () => {
    const home = mkdtempSync(join(tmpdir(), "svelka-rewrite-cas-"));
    const cwd = "/workspace/rewrite-cas";
    try {
      const session = createSession(cwd, home);
      appendMessage(session, { type: "user", content: "first" });
      const base = readSession(session.id, cwd, home);
      const stale: ConversationMessage[] = [{ type: "system", content: "stale compacted summary" }];
      markSessionRewriteBase(stale, base);

      // Simulate another process completing an append while the provider-backed
      // compaction call is still running outside the write lock.
      appendMessage(session, { type: "assistant", content: "new concurrent message" });

      expect(() => rewriteSession(session, stale)).toThrow(/changed during compaction/);
      expect(readSession(session.id, cwd, home).map((message) => message.content)).toEqual([
        "first",
        "new concurrent message",
      ]);

      const freshBase = readSession(session.id, cwd, home);
      const fresh: ConversationMessage[] = [{ type: "system", content: "fresh compacted summary" }];
      markSessionRewriteBase(fresh, freshBase);
      expect(() => rewriteSession(session, fresh)).not.toThrow();
      expect(readSession(session.id, cwd, home).map((message) => message.content)).toEqual([
        "fresh compacted summary",
      ]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("ordinary non-compaction rewrites remain supported", () => {
    const home = mkdtempSync(join(tmpdir(), "svelka-rewrite-normal-"));
    const cwd = "/workspace/rewrite-normal";
    try {
      const session = createSession(cwd, home);
      appendMessage(session, { type: "user", content: "before" });
      expect(() => rewriteSession(session, [{ type: "user", content: "after" }])).not.toThrow();
      expect(readSession(session.id, cwd, home).map((message) => message.content)).toEqual(["after"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
