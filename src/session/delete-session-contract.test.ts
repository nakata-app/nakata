import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendMessage, createSession, deleteSession } from "./store.ts";

test("deleteSession reports whether a JSONL session actually existed", () => {
  const home = mkdtempSync(join(tmpdir(), "session-delete-contract-home-"));
  const cwd = mkdtempSync(join(tmpdir(), "session-delete-contract-project-"));
  const session = createSession(cwd, home);
  appendMessage(session, { type: "user", content: "persist this transcript" });

  expect(deleteSession(session.id, cwd, home)).toBe(true);
  expect(deleteSession(session.id, cwd, home)).toBe(false);
});

test("deleteSession reports a message-less JSONL session as existing", () => {
  const home = mkdtempSync(join(tmpdir(), "session-delete-empty-home-"));
  const cwd = mkdtempSync(join(tmpdir(), "session-delete-empty-project-"));
  const session = createSession(cwd, home);

  expect(deleteSession(session.id, cwd, home)).toBe(true);
  expect(deleteSession(session.id, cwd, home)).toBe(false);
});
