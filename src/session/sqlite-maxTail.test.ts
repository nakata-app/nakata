import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	appendMessage,
	createSession,
	readSession,
} from "./sqlite-store.ts";

const home = mkdtempSync(join(tmpdir(), "svelka-sqlite-maxtail-"));

afterAll(() => {
	rmSync(home, { recursive: true, force: true });
});

describe("SQLite readSession maxTail", () => {
	it("keeps separate runtime homes isolated", () => {
		const otherHome = mkdtempSync(join(tmpdir(), "svelka-sqlite-other-home-"));
		try {
			const cwd = "/workspace/sqlite-home-isolation";
			const session = createSession(cwd, home);
			appendMessage(session, { type: "user", content: "private to first home" });

			expect(readSession(session.id, cwd, otherHome)).toEqual([]);
		} finally {
			rmSync(otherHome, { recursive: true, force: true });
		}
	});

	it("returns no messages when the requested tail length is zero", () => {
		const cwd = "/workspace/sqlite-zero-tail";
		const session = createSession(cwd, home);
		appendMessage(session, { type: "user", content: "first" });
		appendMessage(session, { type: "assistant", content: "second" });

		expect(readSession(session.id, cwd, home, 0)).toEqual([]);
	});

	it("returns the requested tail in chronological order", () => {
		const cwd = "/workspace/sqlite-ordered-tail";
		const session = createSession(cwd, home);
		appendMessage(session, { type: "user", content: "one" });
		appendMessage(session, { type: "assistant", content: "two" });
		appendMessage(session, { type: "user", content: "three" });

		const tail = readSession(session.id, cwd, home, 2);
		expect(tail.map((message) => message.content)).toEqual(["two", "three"]);
	});
});
