import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendMessage, createSession, readSession } from "./sqlite-store.ts";

// A runtime home whose path contains a UUID-shaped directory ABOVE the store
// (CI runners, container roots, agent scratch dirs named by a session id).
// The session id must still be taken from the handle / the file basename,
// never from that unrelated directory.
const DECOY_UUID = "727dfd54-527d-472e-ac4a-dac3502802fc";
const root = mkdtempSync(join(tmpdir(), "svelka-sqlite-uuid-path-"));
const home = join(root, DECOY_UUID, "home");
mkdirSync(home, { recursive: true });

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("SQLite session id resolution", () => {
	it("ignores UUID-shaped directories above the store when appending by handle", () => {
		const cwd = "/workspace/uuid-path";
		const session = createSession(cwd, home);
		expect(session.id).not.toBe(DECOY_UUID);

		appendMessage(session, { type: "user", content: "bound to the real session" });

		const rows = readSession(session.id, cwd, home);
		expect(rows.map((m) => m.content)).toEqual(["bound to the real session"]);
	});

	it("resolves a path-only reference from the file basename, not the directory", () => {
		const cwd = "/workspace/uuid-path-only";
		const session = createSession(cwd, home);

		appendMessage({ path: session.path }, { type: "user", content: "by path" });

		expect(readSession(session.id, cwd, home).map((m) => m.content)).toEqual(["by path"]);
		// Nothing leaked into a phantom session named after the directory.
		expect(readSession(DECOY_UUID, cwd, home)).toEqual([]);
	});
});
