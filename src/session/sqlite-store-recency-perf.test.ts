import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	appendMessage,
	createSession,
	listRecentProjects,
	listSessions,
	setSessionArchived,
	setSessionClosedAt,
} from "./sqlite-store.ts";

function makeTempHome(label: string) {
	const home = mkdtempSync(join(tmpdir(), `svelka-recency-${label}-`));
	return {
		home,
		dbPath: join(home, ".svelka", "sessions.db"),
		cleanup: () => rmSync(home, { recursive: true, force: true }),
	};
}

describe("SQLite session recency indexes and listRecentProjects skip-scan", () => {
	test("EXPLAIN QUERY PLAN eliminates TEMP B-TREE for active and includeArchived listSessions", () => {
		const f = makeTempHome("eqp");
		try {
			const cwd = "/workspace/eqp-proj";
			createSession(cwd, f.home);
			const db = new Database(f.dbPath);
			try {
				const plan = (sql: string, ...args: (string | number)[]) =>
					(
						db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as Array<{
							detail: string;
						}>
					)
						.map((row) => row.detail)
						.join("\n");

				const activePlan = plan(
					"SELECT id, created_at, updated_at, closed_at, first_user_line, archived_at FROM sessions WHERE cwd = ? AND archived_at IS NULL ORDER BY COALESCE(closed_at, updated_at) DESC, created_at DESC LIMIT ?",
					cwd,
					20,
				);
				expect(activePlan).toContain("SEARCH sessions USING INDEX idx_sessions_cwd_active_recency");
				expect(activePlan).not.toContain("USE TEMP B-TREE FOR ORDER BY");

				const archivedPlan = plan(
					"SELECT id, created_at, updated_at, closed_at, first_user_line, archived_at FROM sessions WHERE cwd = ? ORDER BY COALESCE(closed_at, updated_at) DESC, created_at DESC LIMIT ?",
					cwd,
					20,
				);
				expect(archivedPlan).toContain("SEARCH sessions USING INDEX idx_sessions_cwd_recency");
				expect(archivedPlan).not.toContain("USE TEMP B-TREE FOR ORDER BY");
			} finally {
				db.close();
			}
		} finally {
			f.cleanup();
		}
	});

	test("preserves exact COALESCE(closed_at, updated_at) DESC, created_at DESC order with archived rows", () => {
		const f = makeTempHome("order");
		try {
			const cwd = "/workspace/order-proj";
			createSession(cwd, f.home);
			const db = new Database(f.dbPath);
			try {
				db.run("DELETE FROM sessions");
				const insert = db.prepare(
					"INSERT INTO sessions (id, cwd, created_at, updated_at, first_user_line, closed_at, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
				);
				// Mix updated_at, closed_at, created_at tie-breakers, and heavy archived rows
				insert.run("00000000-0000-4000-8000-000000000001", cwd, "2026-01-01T00:00:00.000Z", "2026-01-01T01:00:00.000Z", "old-open", null, null);
				insert.run("00000000-0000-4000-8000-000000000002", cwd, "2026-01-01T00:01:00.000Z", "2026-01-01T02:00:00.000Z", "closed-newer", "2026-01-01T05:00:00.000Z", null);
				insert.run("00000000-0000-4000-8000-000000000003", cwd, "2026-01-01T00:02:00.000Z", "2026-01-01T05:00:00.000Z", "tie-newer-created", null, null);
				insert.run("00000000-0000-4000-8000-000000000004", cwd, "2026-01-01T00:03:00.000Z", "2026-01-01T06:00:00.000Z", "archived-newest", null, "2026-01-01T07:00:00.000Z");
				for (let i = 10; i < 110; i++) {
					insert.run(
						`00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
						cwd,
						"2026-01-01T00:00:00.000Z",
						"2026-01-02T00:00:00.000Z",
						`archived-${i}`,
						null,
						"2026-01-02T00:01:00.000Z",
					);
				}
			} finally {
				db.close();
			}

			const active = listSessions(cwd, f.home, { limit: 10 });
			expect(active.map((s) => s.firstUserLine)).toEqual([
				"tie-newer-created",
				"closed-newer",
				"old-open",
			]);

			const all = listSessions(cwd, f.home, { limit: 5, includeArchived: true });
			expect(all).toHaveLength(5);
			expect(all[0]?.archivedAt).toBeDefined();
		} finally {
			f.cleanup();
		}
	});

	test("listRecentProjects handles empty, all-archived, single-cwd, multi-cwd, excludeCwd, limit<=0, and temp cwds", () => {
		const f = makeTempHome("recent");
		try {
			// Empty DB
			expect(listRecentProjects(f.home, 5)).toEqual([]);
			expect(listRecentProjects(f.home, 0)).toEqual([]);

			const s1 = createSession("/workspace/alpha", f.home);
			appendMessage(s1, { type: "user", content: "alpha" });
			setSessionClosedAt(s1.id, "/workspace/alpha", Date.UTC(2026, 4, 10), f.home);

			const s2 = createSession("/workspace/beta", f.home);
			appendMessage(s2, { type: "user", content: "beta" });
			setSessionClosedAt(s2.id, "/workspace/beta", Date.UTC(2026, 4, 20), f.home);

			const s3 = createSession("/tmp/scratch-should-skip", f.home);
			setSessionClosedAt(s3.id, "/tmp/scratch-should-skip", Date.UTC(2026, 4, 30), f.home);

			const sArchived = createSession("/workspace/archived-only", f.home);
			setSessionClosedAt(sArchived.id, "/workspace/archived-only", Date.UTC(2026, 4, 25), f.home);
			setSessionArchived(sArchived.id, "/workspace/archived-only", true, f.home);

			const recent = listRecentProjects(f.home, 5);
			expect(recent.map((r) => r.cwd)).toEqual(["/workspace/beta", "/workspace/alpha"]);
			expect(recent[0]?.mtimeMs).toBe(Date.UTC(2026, 4, 20));
			expect(recent[1]?.mtimeMs).toBe(Date.UTC(2026, 4, 10));

			const excluded = listRecentProjects(f.home, 5, { excludeCwd: "/workspace/beta" });
			expect(excluded.map((r) => r.cwd)).toEqual(["/workspace/alpha"]);

			// Archive remaining real projects -> only temp left -> empty list
			setSessionArchived(s1.id, "/workspace/alpha", true, f.home);
			setSessionArchived(s2.id, "/workspace/beta", true, f.home);
			expect(listRecentProjects(f.home, 5)).toEqual([]);
		} finally {
			f.cleanup();
		}
	});

	test("migrates legacy DB lacking archived_at, closed_at, and recency indexes cleanly", () => {
		const f = makeTempHome("legacy");
		try {
			mkdirSync(join(f.home, ".svelka"), { recursive: true, mode: 0o700 });
			const legacyDb = new Database(f.dbPath);
			legacyDb.exec(`
				CREATE TABLE sessions (
					id TEXT PRIMARY KEY,
					cwd TEXT NOT NULL,
					created_at TEXT NOT NULL DEFAULT (datetime('now')),
					updated_at TEXT NOT NULL DEFAULT (datetime('now')),
					first_user_line TEXT
				);
				CREATE TABLE messages (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					session_id TEXT NOT NULL,
					type TEXT NOT NULL,
					content TEXT NOT NULL,
					tool_calls TEXT,
					tool_call_id TEXT,
					tool_name TEXT,
					is_error INTEGER DEFAULT 0,
					timestamp TEXT NOT NULL DEFAULT (datetime('now')),
					metadata TEXT
				);
				INSERT INTO sessions (id, cwd, created_at, updated_at, first_user_line)
				VALUES ('11111111-1111-4111-8111-111111111111', '/workspace/legacy', '2025-12-01T00:00:00.000Z', '2025-12-02T00:00:00.000Z', 'hello legacy');
			`);
			legacyDb.close();

			const listed = listSessions("/workspace/legacy", f.home, { limit: 10 });
			expect(listed).toHaveLength(1);
			expect(listed[0]?.firstUserLine).toBe("hello legacy");
			expect(listRecentProjects(f.home, 5).map((r) => r.cwd)).toEqual(["/workspace/legacy"]);

			const checkDb = new Database(f.dbPath);
			try {
				const indexes = (
					checkDb.query("PRAGMA index_list('sessions')").all() as Array<{ name: string }>
				).map((row) => row.name);
				expect(indexes).toContain("idx_sessions_cwd_archived");
				expect(indexes).toContain("idx_sessions_cwd_active_recency");
				expect(indexes).toContain("idx_sessions_cwd_recency");
			} finally {
				checkDb.close();
			}
		} finally {
			f.cleanup();
		}
	});
});
