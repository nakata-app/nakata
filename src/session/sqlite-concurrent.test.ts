// Regression: the SQLite session backend (SVELKA_SESSION_STORE=sqlite) must
// tolerate genuinely concurrent, multi-process access to the shared
// ~/.svelka/sessions.db file — both a cold start (several processes racing to
// create the schema for the first time) and a warm DB (several processes
// racing to createSession/appendMessage against an already-initialized file).
//
// getDb() never configured `PRAGMA busy_timeout`, so any statement issued
// while another connection held the write lock (schema creation, an INSERT,
// etc.) failed IMMEDIATELY with "database is locked" instead of waiting for
// the lock to clear — a real, user-facing crash of createSession/appendMessage
// under ordinary multi-process use (e.g. two svelka tabs, or a cron
// auto-resume job racing an interactive session, in the same project).
//
// A same-process Promise.all would NOT reproduce SQLITE_BUSY the way real
// concurrent connections do: this test spawns genuinely separate OS processes
// against the SAME sessions.db file.
//
// Follow-up (final reliability pass): the COLD-start case above remained
// flaky (~2/8 real runs) even after busy_timeout was added, and did not fully
// resolve at busy_timeout values as high as 30s. Isolated repro traced the
// residual "database is locked" specifically to `PRAGMA journal_mode=WAL`
// during concurrent open on a not-yet-created file (switching journal mode
// needs its own brief exclusive lock that busy_timeout's ordinary busy-
// handler does not reliably cover). getDb() now retries only that one
// statement with a short bounded loop (setWalModeWithRetry); see its comment
// in sqlite-store.ts. That change made this test pass 8/8 consecutive runs
// where it previously flaked roughly every 3rd-4th run.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";

const HELPER = `
import { createSession, appendMessage } from ${JSON.stringify(new URL("./sqlite-store.ts", import.meta.url).pathname)};
const [cwd, home, label] = process.argv.slice(2);
try {
	const session = createSession(cwd, home);
	for (let i = 0; i < 10; i++) {
		appendMessage(session, { type: "user", content: \`\${label}-\${i}\`, timestamp: new Date().toISOString() });
	}
	console.log("ok", label, session.id);
} catch (e) {
	console.log("error", label, e instanceof Error ? e.message : String(e));
}
`;

async function spawnAndCapture(helperPath: string, args: string[]): Promise<string> {
	const proc = Bun.spawn({ cmd: ["bun", helperPath, ...args], stdout: "pipe", stderr: "pipe" });
	const [stdout] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
	return stdout.trim();
}

describe("SQLite session backend — cross-process concurrency", () => {
	test("N concurrent processes creating sessions against a COLD (not-yet-created) sessions.db all succeed", async () => {
		const home = mkdtempSync(join(tmpdir(), "svelka-sqlite-race-"));
		const helperDir = mkdtempSync(join(tmpdir(), "svelka-sqlite-race-helper-"));
		const helperPath = join(helperDir, "helper.ts");
		writeFileSync(helperPath, HELPER, "utf8");
		const cwd = "/workspace/sqlite-race-project";
		try {
			const CONCURRENCY = 8;
			const outputs = await Promise.all(
				Array.from({ length: CONCURRENCY }, (_, i) => spawnAndCapture(helperPath, [cwd, home, `w${i}`])),
			);
			const results = outputs.map((o) => o.split(" "));
			for (const [status, label, detail] of results) {
				expect(status, `${label} should succeed, got: ${detail}`).toBe("ok");
			}

			// Verify every session actually persisted with all its messages —
			// no lost writes, no cross-contamination between sessions.
			const db = new Database(join(home, ".svelka", "sessions.db"));
			const sessions = db.query("SELECT id FROM sessions").all() as Array<{ id: string }>;
			expect(sessions.length).toBe(CONCURRENCY);
			for (const s of sessions) {
				const msgs = db.query("SELECT content FROM messages WHERE session_id = ?").all(s.id) as Array<{
					content: string;
				}>;
				expect(msgs.length).toBe(10);
			}
		} finally {
			rmSync(home, { recursive: true, force: true });
			rmSync(helperDir, { recursive: true, force: true });
		}
	}, 30_000);

	test("N concurrent processes writing against a WARM (already-initialized) sessions.db all succeed", async () => {
		const home = mkdtempSync(join(tmpdir(), "svelka-sqlite-race-warm-"));
		const helperDir = mkdtempSync(join(tmpdir(), "svelka-sqlite-race-warm-helper-"));
		const helperPath = join(helperDir, "helper.ts");
		writeFileSync(helperPath, HELPER, "utf8");
		const cwd = "/workspace/sqlite-race-warm-project";
		try {
			// Warm up: initialize the DB and schema with a single process first.
			await spawnAndCapture(helperPath, [cwd, home, "warmup"]);

			const CONCURRENCY = 8;
			const outputs = await Promise.all(
				Array.from({ length: CONCURRENCY }, (_, i) => spawnAndCapture(helperPath, [cwd, home, `w${i}`])),
			);
			for (const output of outputs) {
				const [status, label, detail] = output.split(" ");
				expect(status, `${label} should succeed, got: ${detail}`).toBe("ok");
			}
		} finally {
			rmSync(home, { recursive: true, force: true });
			rmSync(helperDir, { recursive: true, force: true });
		}
	}, 30_000);
});
