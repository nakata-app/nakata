import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendMessage, createSession, deleteSession, readSession } from "./sqlite-store.ts";

const home = mkdtempSync(join(tmpdir(), "svelka-sqlite-project-isolation-"));

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("SQLite project isolation", () => {
  it("does not read or delete a session through the wrong cwd", () => {
    const cwdA = "/workspace/sqlite-project-a";
    const cwdB = "/workspace/sqlite-project-b";
    const session = createSession(cwdA, home);
    appendMessage(session, { type: "user", content: "private project A history" });

    expect(readSession(session.id, cwdB, home)).toEqual([]);
    expect(deleteSession(session.id, cwdB, home)).toBe(false);

    expect(readSession(session.id, cwdA, home).map((message) => message.content)).toEqual([
      "private project A history",
    ]);
    expect(deleteSession(session.id, cwdA, home)).toBe(true);
    expect(readSession(session.id, cwdA, home)).toEqual([]);
  });
});
