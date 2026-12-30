import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, mkdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	appendMessage,
	createSession,
	deleteSession,
	getSessionEntry,
	listSessions,
	projectDir,
	setSessionArchived,
	setSessionClosedAt,
} from "./jsonl-store.ts";
import { saveSessionMeta } from "./meta.ts";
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

	test("provides O(1) getSessionEntry and resilient .sessions-index.json on >128 sessions", () => {
		const cwd = "/workspace/indexed-project";
		const dir = projectDir(cwd, home);
		mkdirSync(dir, { recursive: true });
		const now = Date.now();
		let targetId = "";
		for (let i = 0; i < 150; i++) {
			const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
			if (i === 75) targetId = id;
			writeFileSync(
				join(dir, `${id}.jsonl`),
				`${JSON.stringify({ type: "user", content: `session ${i}`, timestamp: new Date(now - i * 1000).toISOString() })}\n`,
			);
			writeFileSync(
				join(dir, `${id}.meta.json`),
				JSON.stringify({ seq: i + 1, createdAt: now - i * 1000, closedAt: now - i * 500 }),
			);
		}

		// O(1) single-session lookup
		expect(getSessionEntry("../escape", cwd, home)).toBeUndefined();
		const entry = getSessionEntry(targetId, cwd, home, { includeFirstUserLine: true });
		expect(entry?.id).toBe(targetId);
		expect(entry?.seq).toBe(76);
		expect(entry?.firstUserLine).toContain("session 75");

		// Indexed listSessions respects limit, closedAt, and archivedAt
		const top5 = listSessions(cwd, home, { limit: 5 });
		expect(top5).toHaveLength(5);
		expect(top5[0]?.id).toBe("00000000-0000-4000-8000-000000000000");

		// External archive + title mutation reflected
		expect(setSessionArchived(top5[0]!.id, cwd, true, home)).toBe(true);
		expect(getSessionEntry(top5[0]!.id, cwd, home)).toBeUndefined();
		expect(getSessionEntry(top5[0]!.id, cwd, home, { includeArchived: true })?.archivedAt).toEqual(expect.any(Number));
		saveSessionMeta(cwd, top5[1]!.id, { title: "renamed-external" }, home);
		const afterMeta = listSessions(cwd, home, { limit: 5 });
		expect(afterMeta.find((e) => e.id === top5[1]!.id)?.title).toBe("renamed-external");

		// External file creation & deletion reflected
		const added = createSession(cwd, home);
		appendMessage(added, { type: "user", content: "brand new session" });
		const afterAdd = listSessions(cwd, home, { limit: 5 });
		expect(afterAdd.some((e) => e.id === added.id)).toBe(true);
		expect(deleteSession(added.id, cwd, home)).toBe(true);
		expect(listSessions(cwd, home, { limit: 5 }).some((e) => e.id === added.id)).toBe(false);

		// Symlinked or corrupt .sessions-index.json fails closed and rebuilds cleanly
		const idxPath = join(dir, ".sessions-index.json");
		const decoy = join(home, "decoy-sessions.json");
		writeFileSync(decoy, JSON.stringify({ v: 1, entries: [] }));
		rmSync(idxPath, { force: true });
		symlinkSync(decoy, idxPath);
		expect(listSessions(cwd, home, { limit: 3 })).toHaveLength(3);

		rmSync(idxPath, { force: true });
		writeFileSync(idxPath, "{broken");
		expect(listSessions(cwd, home, { limit: 3 })).toHaveLength(3);

		// Out-of-process append & utimesSync touch recovery on indexed (>128) project
		const touchedId = "00000000-0000-4000-8000-000000000140";
		const touchedPath = join(dir, `${touchedId}.jsonl`);
		const touchedMetaPath = join(dir, `${touchedId}.meta.json`);
		// Same-second/same-size in-place meta rewrite with preserved mtimeMs (only ctimeMs changes)
		const origMetaStat = statSync(touchedMetaPath);
		const newMetaRaw = JSON.stringify({ seq: 141, createdAt: now - 140 * 1000, title: "in-place!" });
		writeFileSync(touchedMetaPath, newMetaRaw);
		utimesSync(touchedMetaPath, origMetaStat.atime, origMetaStat.mtime);
		appendFileSync(
			touchedPath,
			`${JSON.stringify({ type: "user", content: "out-of-process-append", timestamp: new Date(now + 10_000).toISOString() })}\n`,
		);
		const future = new Date(now + 120_000);
		utimesSync(touchedPath, future, future);
		// Remove closedAt on meta so mtimeMs governs ranking and verify full list + getSessionEntry reflect both
		writeFileSync(touchedMetaPath, JSON.stringify({ seq: 141, title: "touched-live" }));
		const fullAfterTouch = listSessions(cwd, home);
		expect(fullAfterTouch[0]?.id).toBe(touchedId);
		expect(fullAfterTouch[0]?.title).toBe("touched-live");
		expect(getSessionEntry(touchedId, cwd, home)?.title).toBe("touched-live");
	});
});
