import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendMessage, createSession, readSession, rewriteSession } from "./sqlite-store.ts";

describe("SQLite rewrite metadata preservation", () => {
  it("keeps imported-session provenance across compaction rewrites", () => {
    const home = mkdtempSync(join(tmpdir(), "svelka-sqlite-rewrite-metadata-"));
    try {
      const cwd = "/workspace/sqlite-imported-provenance";
      const session = createSession(cwd, home);
      const imported = {
        importedFrom: "claude",
        externalSessionId: "external-1",
        externalTimestamp: "2026-01-01T00:00:00Z",
      };
      appendMessage(session, { type: "user", content: "Prefer small focused commits." }, imported);
      appendMessage(session, { type: "assistant", content: "Understood." }, imported);

      const before = readSession(session.id, cwd, home);
      expect(before[0]?.metadata).toMatchObject(imported);
      rewriteSession(session, before);

      const after = readSession(session.id, cwd, home);
      expect(after).toHaveLength(2);
      expect(after[0]?.metadata).toMatchObject(imported);
      expect(after[1]?.metadata).toMatchObject(imported);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
