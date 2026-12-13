import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	appendMessage,
	createSession,
	readSessionHistoryPage,
	readSessionWindow,
	readSessionWindowAsync,
} from "./store.ts";

const home = mkdtempSync(join(tmpdir(), "svelka-session-window-"));
const cwd = "/workspace/session-window";
const session = createSession(cwd, home);
appendMessage(session, { type: "user", content: "one" });
appendMessage(session, { type: "assistant", content: "two" });
appendMessage(session, { type: "user", content: "three" });

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("session tail windows", () => {
	it("distinguishes an exact-size session from a truncated one", () => {
		const empty = readSessionWindow(session.id, cwd, home, 0);
		expect(empty.truncated).toBe(true);
		expect(empty.messages).toEqual([]);

		const exact = readSessionWindow(session.id, cwd, home, 3);
		expect(exact.truncated).toBe(false);
		expect(exact.messages.map((message) => message.content)).toEqual([
			"one",
			"two",
			"three",
		]);

		const capped = readSessionWindow(session.id, cwd, home, 2);
		expect(capped.truncated).toBe(true);
		expect(capped.messages.map((message) => message.content)).toEqual([
			"two",
			"three",
		]);
	});

	it("provides the same truncation signal asynchronously", async () => {
		const capped = await readSessionWindowAsync(session.id, cwd, home, 2);
		expect(capped.truncated).toBe(true);
		expect(capped.messages.map((message) => message.content)).toEqual([
			"two",
			"three",
		]);
	});

	it("expands explicitly toward older messages without duplicates", () => {
		const initial = readSessionHistoryPage(session.id, cwd, home, 2);
		const older = readSessionHistoryPage(
			session.id,
			cwd,
			home,
			2,
			initial.startIndex,
		);
		const oldest = readSessionHistoryPage(
			session.id,
			cwd,
			home,
			2,
			older.startIndex,
		);

		expect(initial.messages.map((message) => message.content)).toEqual(["two", "three"]);
		expect(initial.hasOlder).toBe(true);
		expect(older.messages.map((message) => message.content)).toEqual(["one"]);
		expect(older.hasOlder).toBe(false);
		expect(oldest.messages).toEqual([]);
		expect(oldest.hasOlder).toBe(false);
	});
});
