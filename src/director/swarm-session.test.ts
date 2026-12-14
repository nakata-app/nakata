import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	clearSessionsForTest,
	completeSession,
	configureAgentHistoryPersistence,
	createSession,
	getSession,
	listSessions,
	sessionWorkerActivity,
	sessionWorkerDone,
	sessionWorkerError,
	sessionWorkerStart,
	sessionsForParent,
	trackSessionFromProgress,
} from "./swarm-session.ts";

describe("swarm sessions (first-class inspectable objects, all kinds)", () => {
	test("dispatch records workers, events, results; completed session stays inspectable", () => {
		clearSessionsForTest();
		const s = createSession("zeus", 2, "parent-1");
		expect(s.status).toBe("running");
		expect(s.kind).toBe("zeus");
		sessionWorkerStart(s.id, 0, "reader", "read engine.ts");
		sessionWorkerStart(s.id, 1, "scout", "search providers");
		sessionWorkerActivity(s.id, 0, "reader", "reading engine.ts");
		sessionWorkerDone(s.id, 0, { summary: "found lifecycle", confidence: 90 });
		sessionWorkerError(s.id, 1, "timeout");
		completeSession(s.id, "failed", "partial report");
		const got = getSession(s.id)!;
		expect(got.status).toBe("failed");
		expect(got.workers[0]?.state).toBe("done");
		expect(got.workers[1]?.state).toBe("error");
		expect(got.events.length).toBeGreaterThanOrEqual(4);
		expect(got.report).toBe("partial report");
		// Completed sessions remain listed for inspection.
		expect(listSessions().some((x) => x.id === s.id)).toBe(true);
		// Terminal transition is final: no overwrite.
		expect(completeSession(s.id, "completed")).toBe(false);
		expect(getSession(s.id)?.status).toBe("failed");
	});

	test("progress stream maintains fleet/nest sessions without touching workers", () => {
		clearSessionsForTest();
		const s = createSession("fleet", 0, "parent-2");
		trackSessionFromProgress(s.id, { phase: "start", index: 0, total: 2, workerType: "scout", task: "map code" });
		trackSessionFromProgress(s.id, { phase: "running", index: 0, total: 2, workerType: "scout", activity: "grepping foo" });
		trackSessionFromProgress(s.id, { phase: "running", index: 0, total: 2, workerType: "scout", activity: "grepping foo" });
		trackSessionFromProgress(s.id, { phase: "done", index: 0, total: 2, workerType: "scout", summary: "mapped", confidence: 70 });
		const got = getSession(s.id)!;
		expect(got.total).toBe(2);
		expect(got.workers[0]?.state).toBe("done");
		// Duplicate activity deduped to one event.
		expect(got.events.filter((e) => e.phase === "activity").length).toBe(1);
		// Parent-scoped lookup finds only running owned sessions.
		expect(sessionsForParent("parent-2").map((x) => x.id)).toEqual([s.id]);
		completeSession(s.id, "completed");
		expect(sessionsForParent("parent-2")).toEqual([]);
	});

	test("viewing does not mutate execution state", () => {
		clearSessionsForTest();
		const s = createSession("nest", 1);
		sessionWorkerStart(s.id, 0, "reader", "task");
		const before = JSON.stringify(getSession(s.id)?.workers);
		// Read-only inspection paths.
		getSession(s.id);
		listSessions();
		listSessions("nest");
		expect(JSON.stringify(getSession(s.id)?.workers)).toBe(before);
	});

	test("workflow sessions stream transcript deltas and persist history across restarts", () => {
		clearSessionsForTest();
		const dir = mkdtempSync(join(tmpdir(), "nakata-agent-history-"));
		const historyFile = join(dir, "agent-history.json");
		try {
			configureAgentHistoryPersistence(historyFile);
			const s = createSession("workflow", 1, "parent-wf");
			trackSessionFromProgress(s.id, { phase: "start", index: 0, total: 1, workerType: "scout", task: "map routes" });
			trackSessionFromProgress(s.id, { phase: "running", index: 0, total: 1, workerType: "scout", textDelta: "Checking src/routes\n" });
			trackSessionFromProgress(s.id, { phase: "running", index: 0, total: 1, workerType: "scout", activity: "reading routes.ts" });
			trackSessionFromProgress(s.id, { phase: "done", index: 0, total: 1, workerType: "scout", summary: "3 routes mapped" });
			completeSession(s.id, "completed", "done");

			// Simulate fresh startup reading persisted history from disk.
			clearSessionsForTest();
			expect(listSessions("workflow")).toHaveLength(0);
			configureAgentHistoryPersistence(historyFile);
			const restored = listSessions("workflow");
			expect(restored).toHaveLength(1);
			expect(restored[0]!.id).toBe(s.id);
			expect(restored[0]!.status).toBe("completed");
			expect(restored[0]!.workers[0]?.transcript).toContain("Checking src/routes");
			expect(restored[0]!.workers[0]?.summary).toBe("3 routes mapped");
		} finally {
			clearSessionsForTest();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
