import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cancelInspectableSession, listInspectableSessions, sessionDetail } from "../director/session-list.ts";
import { SwarmQueue } from "./queue.ts";
import { listSwarmRuns } from "./runtime.ts";

function swarmDir(cwd: string, sessionId: string): string {
	const dir = join(cwd, ".nakata", "swarm", createHash("sha256").update(sessionId).digest("hex"));
	mkdirSync(dir, { recursive: true });
	return dir;
}

describe("Swarm read-only summary path, aggregates parity, and cache coherence", () => {
	test("preserves exact verifier verdicts past 2000 chars and past task #50, plus full/summaryOnly/runId modes", () => {
		const cwd = mkdtempSync(join(tmpdir(), "swarm-ro-parity-"));
		const sessionId = "owner-parity";
		try {
			const dir = swarmDir(cwd, sessionId);
			const id = randomUUID();
			const dbPath = join(dir, `${id}.db`);
			const q = new SwarmQueue(dbPath);
			q.setMeta("created-at", String(Date.now() - 30_000));
			q.setMeta("completed-at", String(Date.now() - 5_000));
			q.setMeta("isolation", "worktree");
			q.setMeta("execution-cwd", cwd);
			q.setMeta(
				"intelligence",
				JSON.stringify({
					complexity: "moderate",
					workerCount: 4,
					readOnlyWorkers: 3,
					writeWorkers: 1,
					reasons: ["test"],
				}),
			);

			const bigPrefix = "A".repeat(4500);
			const passVerifierResult = `${bigPrefix}\nSVELKA_EVIDENCE: {"summary":"verified","claims":[{"claim":"ok","evidence":["src/a.ts:1"]}],"verification":["bun test"],"uncertainties":[],"verdict":"pass"}`;
			const failVerifierResult = `${bigPrefix}\nSVELKA_EVIDENCE: {"summary":"failed","claims":[],"verification":[],"uncertainties":["gap"],"verdict":"fail"}`;
			const bigWorkerResult = "W".repeat(5000);

			// 55 tasks: task 1..50 workers (with 1 pass verifier at #10), #52 high-risk title, #54 adversarial fail verifier
			for (let i = 1; i <= 55; i++) {
				let title = `Inspect module ${i}`;
				let res = bigWorkerResult;
				if (i === 10) {
					title = "Verify: Inspect module 9";
					res = passVerifierResult;
				} else if (i === 52) {
					title = "Patch auth bypass in login";
				} else if (i === 54) {
					title = "Adversarial verify: Patch auth bypass in login";
					res = failVerifierResult;
				}
				const tid = q.add(title, JSON.stringify({ title, prompt: "p", success: "s", readOnly: true }));
				const claimed = q.claim("w1");
				if (claimed) q.complete("w1", tid, res);
			}
			q.close();

			// Default mode: 50 tasks capped at 2000 chars, aggregates scan ALL 55 tasks including tail verifiers & high-risk
			const [def] = listSwarmRuns(cwd, sessionId);
			expect(def).toBeDefined();
			expect(def!.runId).toBe(id);
			expect(def!.status).toBe("completed");
			expect(def!.isolation).toBe("worktree");
			expect(def!.cwd).toBe(cwd);
			expect(def!.counts).toEqual({ total: 55, done: 55, failed: 0, pending: 0, running: 0, cancelled: 0 });
			expect(def!.tasks).toHaveLength(50);
			expect(def!.omittedTasks).toBe(5);
			expect(def!.tasks[0]!.result).toHaveLength(2000);
			expect(def!.tasks[9]!.result).toHaveLength(2000);
			expect(def!.aggregates.verification).toEqual({
				verifiers: 2,
				adversarial: 1,
				passed: 1,
				failed: 1,
				missing: 0,
			});
			expect(def!.aggregates.risk.highRisk).toContain("Patch auth bypass in login");

			// Full mode: all 55 tasks, each capped at 2000 chars
			const [full] = listSwarmRuns(cwd, sessionId, { full: true, runId: id });
			expect(full?.tasks).toHaveLength(55);
			expect(full?.omittedTasks).toBe(0);
			expect(full?.aggregates.verification).toEqual(def!.aggregates.verification);

			// Summary-only mode via listInspectableSessions
			const sessions = listInspectableSessions(cwd, sessionId);
			const entry = sessions.find((s) => s.id === id);
			expect(entry).toMatchObject({
				kind: "swarm",
				id,
				status: "completed",
				total: 55,
				done: 55,
			});
			expect(entry?.intelligence).toMatchObject({ complexity: "moderate", workerCount: 4 });

			// sessionDetail uses single-run lookup
			const detail = sessionDetail("swarm", id, cwd, sessionId);
			expect(detail?.workers).toHaveLength(55);
			expect(detail?.workers[0]?.summary).toHaveLength(2000);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("handles corrupt DBs, legacy DB without swarm_meta, unmigrated DB, and invalid runId safely", () => {
		const cwd = mkdtempSync(join(tmpdir(), "swarm-ro-bad-"));
		const sessionId = "owner-bad";
		try {
			const dir = swarmDir(cwd, sessionId);
			// 1. Corrupt non-SQLite file
			const corruptId = randomUUID();
			writeFileSync(join(dir, `${corruptId}.db`), "corrupted garbage bytes");

			// 2. Legacy DB with tasks table but NO swarm_meta table
			const legacyId = randomUUID();
			const legacyDb = new Database(join(dir, `${legacyId}.db`));
			legacyDb.exec(`
				CREATE TABLE tasks (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					title TEXT NOT NULL,
					status TEXT NOT NULL DEFAULT 'pending',
					result TEXT,
					error TEXT
				);
				INSERT INTO tasks (title, status, result) VALUES ('Legacy task', 'done', 'ok');
			`);
			legacyDb.close();

			// 3. Unmigrated valid SQLite DB with no tasks table
			const unmigratedId = randomUUID();
			const unmigratedDb = new Database(join(dir, `${unmigratedId}.db`));
			unmigratedDb.exec("CREATE TABLE unrelated (x INT)");
			unmigratedDb.close();

			const runs = listSwarmRuns(cwd, sessionId);
			const byId = new Map(runs.map((r) => [r.runId, r]));
			expect(byId.has(corruptId)).toBe(false);
			expect(byId.get(legacyId)?.counts.done).toBe(1);
			expect(byId.get(legacyId)?.status).toBe("completed");
			expect(byId.get(unmigratedId)?.counts.total).toBe(0);

			// Path traversal in runId rejected cleanly
			expect(listSwarmRuns(cwd, sessionId, { runId: "../../etc/passwd" })).toEqual([]);
			expect(listSwarmRuns(cwd, sessionId, { runId: randomUUID() })).toEqual([]);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("stat-validated cache invalidates on out-of-band WAL writes and cancelInspectableSession", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "swarm-ro-coherence-"));
		const sessionId = "owner-coherence";
		try {
			const dir = swarmDir(cwd, sessionId);
			const id = randomUUID();
			const dbPath = join(dir, `${id}.db`);
			const q = new SwarmQueue(dbPath);
			q.setMeta("created-at", String(Date.now() - 10_000));
			const t1 = q.add("Task 1", JSON.stringify({ title: "Task 1", prompt: "p", success: "s", readOnly: true }));
			q.add("Task 2", JSON.stringify({ title: "Task 2", prompt: "p", success: "s", readOnly: true }));
			q.close();

			// Prime cache (both summaryOnly and default)
			expect(listInspectableSessions(cwd, sessionId).find((s) => s.id === id)).toMatchObject({
				status: "interrupted",
				total: 2,
				done: 0,
			});
			expect(listSwarmRuns(cwd, sessionId, { runId: id })[0]?.counts.pending).toBe(2);

			// Out-of-band writer keeps WAL open while mutating DB (tests -wal signature validation!)
			const writer = new SwarmQueue(dbPath);
			try {
				const claimed = writer.claim("ext-worker");
				expect(claimed?.id).toBe(t1);
				writer.complete("ext-worker", t1, "done externally");

				// Must observe updated count immediately even while writer holds open WAL!
				expect(listInspectableSessions(cwd, sessionId).find((s) => s.id === id)).toMatchObject({
					status: "interrupted",
					total: 2,
					done: 1,
				});
				expect(listSwarmRuns(cwd, sessionId, { runId: id })[0]?.counts.done).toBe(1);
			} finally {
				writer.close();
			}

			// Cancel via cancelInspectableSession must invalidate cache immediately
			const cancelRes = await cancelInspectableSession("swarm", id, cwd, sessionId);
			expect(cancelRes.cancelled).toBe(true);
			expect(listInspectableSessions(cwd, sessionId).find((s) => s.id === id)?.status).toBe("cancelled");
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("0-byte and truncated .db files fail closed without mutating disk on read path", () => {
		const cwd = mkdtempSync(join(tmpdir(), "swarm-ro-zero-"));
		const sessionId = "owner-zero";
		try {
			const dir = swarmDir(cwd, sessionId);
			const zeroId = randomUUID();
			const zeroPath = join(dir, `${zeroId}.db`);
			writeFileSync(zeroPath, "");

			const truncId = randomUUID();
			const truncPath = join(dir, `${truncId}.db`);
			writeFileSync(truncPath, "SQLite format 3\0partial");

			const allModes = [
				listSwarmRuns(cwd, sessionId),
				listSwarmRuns(cwd, sessionId, { summaryOnly: true }),
				listSwarmRuns(cwd, sessionId, { full: true }),
				listSwarmRuns(cwd, sessionId, { runId: zeroId }),
				listSwarmRuns(cwd, sessionId, { runId: truncId }),
			];
			for (const runs of allModes) {
				expect(runs).toEqual([]);
			}

			// Zero disk mutation: sizes unchanged and no -wal/-shm sidecars created
			expect(statSync(zeroPath).size).toBe(0);
			expect(statSync(truncPath).size).toBe("SQLite format 3\0partial".length);
			expect(existsSync(`${zeroPath}-wal`)).toBe(false);
			expect(existsSync(`${zeroPath}-shm`)).toBe(false);
			expect(existsSync(`${truncPath}-wal`)).toBe(false);
			expect(existsSync(`${truncPath}-shm`)).toBe(false);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("mutating returned run.tasks[i] or aggregates does not poison swarmSummaryCache", () => {
		const cwd = mkdtempSync(join(tmpdir(), "swarm-ro-clone-"));
		const sessionId = "owner-clone";
		try {
			const dir = swarmDir(cwd, sessionId);
			const id = randomUUID();
			const dbPath = join(dir, `${id}.db`);
			const q = new SwarmQueue(dbPath);
			q.setMeta("created-at", String(Date.now() - 5_000));
			q.setMeta("completed-at", String(Date.now() - 1_000));
			const tid = q.add("Task A", JSON.stringify({ title: "Task A", prompt: "p", success: "s", readOnly: true }));
			const claimed = q.claim("w1");
			if (claimed) q.complete("w1", tid, "clean output");
			q.close();

			// First read populates cache; second read hits cache
			const first = listSwarmRuns(cwd, sessionId, { runId: id })[0];
			expect(first).toBeDefined();
			expect(first!.tasks).toHaveLength(1);
			expect(first!.tasks[0]!.status).toBe("done");
			expect(first!.tasks[0]!.result).toBe("clean output");

			// Mutate returned task object, tasks array, and aggregates
			first!.tasks[0]!.status = "failed";
			first!.tasks[0]!.result = "tampered";
			first!.tasks[0]!.error = "injected";
			first!.tasks.push({ id: 999, title: "Ghost", status: "failed", result: null, error: "ghost" });
			first!.aggregates.verification.passed = 999;
			first!.aggregates.risk.highRisk.push("Injected");

			// Subsequent cached read must remain pristine
			const second = listSwarmRuns(cwd, sessionId, { runId: id })[0];
			expect(second).toBeDefined();
			expect(second!.tasks).toHaveLength(1);
			expect(second!.tasks[0]).toMatchObject({
				id: tid,
				title: "Task A",
				status: "done",
				result: "clean output",
				error: null,
			});
			expect(second!.aggregates.verification.passed).toBe(0);
			expect(second!.aggregates.risk.highRisk).toEqual([]);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});
