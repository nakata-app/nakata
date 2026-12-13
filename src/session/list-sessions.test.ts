import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	appendMessage,
	createSession,
	listSessions,
	setSessionArchived,
	setSessionClosedAt,
} from "./jsonl-store.ts";
import {
	appendMessage as appendSqliteMessage,
	createSession as createSqliteSession,
	listSessions as listSqliteSessions,
	setSessionArchived as setSqliteSessionArchived,
	setSessionClosedAt as setSqliteSessionClosedAt,
} from "./sqlite-store.ts";

let home = "";

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "svelka-list-sessions-"));
});

afterEach(() => {
	rmSync(home, { recursive: true, force: true });
});

describe("listSessions bounds", () => {
	test("limits after sequence ordering, not recent-close ordering", () => {
		const cwd = "/workspace/sequence-order";
		const lowerSeq = createSession(cwd, home);
		appendMessage(lowerSeq, { type: "user", content: "lower sequence" });
		const higherSeq = createSession(cwd, home);
		appendMessage(higherSeq, { type: "user", content: "higher sequence" });

		const future = new Date(Date.now() + 60_000);
		utimesSync(lowerSeq.path, future, future);

		expect(listSessions(cwd, home, { limit: 1 })[0]?.id).toBe(lowerSeq.id);
		const limited = listSessions(cwd, home, {
			limit: 1,
			order: "sequence",
		});
		expect(limited).toHaveLength(1);
		expect(limited[0]?.id).toBe(higherSeq.id);
		expect(limited[0]?.firstUserLine).toContain("higher sequence");
		const metadataOnly = listSessions(cwd, home, {
			order: "sequence",
			includeFirstUserLine: false,
		});
		expect(metadataOnly).toHaveLength(2);
		expect(metadataOnly.every((entry) => entry.firstUserLine === undefined)).toBe(
			true,
		);
		expect(listSessions(cwd, home, { limit: 0 })).toEqual([]);
	});


	test("ranks by true close time and exposes open/close timestamps in both backends", () => {
		const cwd = "/workspace/close-order";
		const older = createSession(cwd, home);
		appendMessage(older, { type: "user", content: "older" });
		const newer = createSession(cwd, home);
		appendMessage(newer, { type: "user", content: "newer" });
		const now = Date.now();
		expect(setSessionClosedAt(newer.id, cwd, now - 2_000, home)).toBe(true);
		expect(setSessionClosedAt(older.id, cwd, now - 1_000, home)).toBe(true);
		const jsonl = listSessions(cwd, home);
		expect(jsonl.map((entry) => entry.id)).toEqual([older.id, newer.id]);
		expect(jsonl[0]?.createdAt).toEqual(expect.any(Number));
		expect(jsonl[0]?.closedAt).toBe(now - 1_000);

		const sqliteCwd = "/workspace/sqlite-close-order";
		const sqliteOlder = createSqliteSession(sqliteCwd, home);
		appendSqliteMessage(sqliteOlder, { type: "user", content: "older" });
		const sqliteNewer = createSqliteSession(sqliteCwd, home);
		appendSqliteMessage(sqliteNewer, { type: "user", content: "newer" });
		expect(setSqliteSessionClosedAt(sqliteNewer.id, sqliteCwd, now - 2_000, home)).toBe(true);
		expect(setSqliteSessionClosedAt(sqliteOlder.id, sqliteCwd, now - 1_000, home)).toBe(true);
		const sqlite = listSqliteSessions(sqliteCwd, home);
		expect(sqlite.map((entry) => entry.id)).toEqual([sqliteOlder.id, sqliteNewer.id]);
		expect(sqlite[0]?.createdAt).toEqual(expect.any(Number));
		expect(sqlite[0]?.closedAt).toBe(now - 1_000);
	});

	test("applies the same limit contract to SQLite", () => {
		const cwd = "/workspace/sqlite-limit";
		const first = createSqliteSession(cwd, home);
		appendSqliteMessage(first, { type: "user", content: "first" });
		const second = createSqliteSession(cwd, home);
		appendSqliteMessage(second, { type: "user", content: "second" });

		expect(listSqliteSessions(cwd, home, { limit: 1 })).toHaveLength(1);
		const metadataOnly = listSqliteSessions(cwd, home, {
			includeFirstUserLine: false,
		});
		expect(metadataOnly).toHaveLength(2);
		expect(metadataOnly.every((entry) => entry.firstUserLine === undefined)).toBe(
			true,
		);
		expect(listSqliteSessions(cwd, home, { limit: 0 })).toEqual([]);
	});

	test("keeps archived sessions recoverable in both backends", () => {
		const cwd = "/workspace/archive-visibility";
		const jsonl = createSession(cwd, home);
		appendMessage(jsonl, { type: "user", content: "jsonl" });
		expect(setSessionArchived(jsonl.id, cwd, true, home)).toBe(true);
		expect(listSessions(cwd, home)).toHaveLength(0);
		expect(listSessions(cwd, home, { includeArchived: true })[0]?.archivedAt).toEqual(expect.any(Number));

		const sqlite = createSqliteSession(cwd, home);
		appendSqliteMessage(sqlite, { type: "user", content: "sqlite" });
		expect(setSqliteSessionArchived(sqlite.id, cwd, true, home)).toBe(true);
		expect(listSqliteSessions(cwd, home)).toHaveLength(0);
		expect(listSqliteSessions(cwd, home, { includeArchived: true })[0]?.archivedAt).toEqual(expect.any(Number));
	});
});
