import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { ActStore } from "./store.ts";
import {
	recoverExecution,
	recoverLatestForSession,
	shouldContinue,
	workPacketFromAct,
} from "./recovery.ts";

function freshStore(): { store: ActStore; home: string; cwd: string } {
	const home = mkdtempSync(join(tmpdir(), "recover-home-"));
	return { store: new ActStore(cwd, home), home, cwd };
}
const cwd = "/proj/recover";
function logFile(home: string, id: string): string {
	const key = createHash("sha256").update(cwd).digest("base64url").slice(0, 32);
	return join(home, ".svelka", "projects", key, "acts", id, "events.jsonl");
}
// Simulate a process restart: a NEW ActStore instance over the same on-disk home.
function restart(home: string): ActStore {
	return new ActStore(cwd, home);
}

describe("recovery — crash/restart reconstruction (V1 M3)", () => {
	test("CASE C: runtime committed a transition, then crash -> restart restores committed state", () => {
		const { store, home } = freshStore();
		const a = store.open({ sessionId: "s", goal: "fix defect" });
		store.record(a.id, { edited: "fixture.txt" }); // committed transition
		// New process: reopen from disk.
		const pkt = recoverExecution(restart(home), a.id);
		expect(pkt?.executionId).toBe(a.id);
		expect(pkt?.objective).toBe("fix defect");
		expect(pkt?.status).toBe("running");
		expect(pkt?.version).toBe(2); // open + record
		expect(pkt?.resumability).toBe("resumable");
	});

	test("CASE B: an uncommitted (torn) tail is dropped; committed state survives", () => {
		const { store, home } = freshStore();
		const a = store.open({ sessionId: "s", goal: "g" });
		store.record(a.id, { step: 1 }); // cursor 2 committed
		// Simulate a crash MID-APPEND: a torn, newline-less final line.
		appendFileSync(logFile(home, a.id), '{"actId":"x","seq":3,"type":"record"');
		const pkt = recoverExecution(restart(home), a.id);
		// The torn proposal disappears; last committed version wins.
		expect(pkt?.version).toBe(2);
		expect(pkt?.status).toBe("running");
	});

	test("CASE D: model/provider died -> Execution is NOT auto-completed", () => {
		const { store, home } = freshStore();
		const a = store.open({ sessionId: "s", goal: "g" });
		store.record(a.id, { attempted: true });
		// No close was ever committed (the Attempt/provider just died).
		const pkt = recoverExecution(restart(home), a.id);
		expect(pkt?.status).toBe("running");
		expect(pkt?.outcome).toBeNull();
		expect(shouldContinue(pkt)).toBe(true);
	});

	test("unresolved durable tool operation blocks blind resume", () => {
		const { store, home } = freshStore();
		const a = store.open({ sessionId: "s", goal: "recover tool" });
		store.record(a.id, {
			type: "tool_operation",
			operation: {
				id: "op-pending",
				toolCallId: "call-pending",
				toolName: "Write",
				status: "running",
				version: 1,
				createdAt: 10,
				startedAt: 10,
			},
		});
		const pkt = recoverExecution(restart(home), a.id)!;
		expect(pkt.operations).toHaveLength(1);
		expect(shouldContinue(pkt)).toBe(false);
	});

	test("CASE E: waiting (suspended) survives restart", () => {
		const { store, home } = freshStore();
		const a = store.open({ sessionId: "s", goal: "g" });
		store.suspend(a.id, "needs prod credential");
		const pkt = recoverExecution(restart(home), a.id);
		expect(pkt?.status).toBe("suspended");
		expect(pkt?.resumability).toBe("resumable"); // resumable when input arrives
		expect(shouldContinue(pkt)).toBe(true);
	});

	test("CASE F: a COMPLETED Execution does not rerun after restart", () => {
		const { store, home } = freshStore();
		const a = store.open({ sessionId: "s", goal: "g" });
		store.close(a.id, { outcome: "VERIFIED", evidence: ["checks-passed: 1"] });
		const pkt = recoverExecution(restart(home), a.id);
		expect(pkt?.status).toBe("verified");
		expect(pkt?.resumability).toBe("terminal");
		expect(shouldContinue(pkt)).toBe(false);
	});

	test("failed/cancelled Executions are terminal and do not rerun", () => {
		const { store, home } = freshStore();
		const f = store.open({ sessionId: "s", goal: "g" });
		store.close(f.id, { outcome: "FAILED" });
		const c = store.open({ sessionId: "s", goal: "g2" });
		store.cancel(c.id, "user aborted");
		const r = restart(home);
		expect(shouldContinue(recoverExecution(r, f.id))).toBe(false);
		expect(shouldContinue(recoverExecution(r, c.id))).toBe(false);
	});

	test("legacy: no durable Act -> null (caller falls back to transcript)", () => {
		const { store } = freshStore();
		expect(recoverExecution(store, "does-not-exist")).toBeNull();
		expect(shouldContinue(null)).toBe(false);
	});

	test("resume UX: recoverLatestForSession returns the same durable identity", () => {
		const { store, home } = freshStore();
		const a = store.open({ sessionId: "sess-42", goal: "resume me" });
		store.record(a.id, { step: 1 });
		const pkt = recoverLatestForSession(restart(home), "sess-42");
		expect(pkt?.executionId).toBe(a.id);
		expect(pkt?.sessionId).toBe("sess-42");
		expect(pkt?.objective).toBe("resume me");
	});

	test("work packet carries no hidden reasoning — only committed observable state", () => {
		const { store } = freshStore();
		const a = store.open({ sessionId: "s", goal: "g" });
		const pkt = workPacketFromAct(store.reopen(a.id));
		// The packet's keys are exactly the durable/observable set (no CoT field).
		expect(Object.keys(pkt).sort()).toEqual(
			[
				"createdAt",
				"evidence",
				"executionId",
				"objective",
				"operations",
				"outcome",
				"resumability",
				"sessionId",
				"status",
				"updatedAt",
				"version",
			].sort(),
		);
	});

	test("tool operations are recovered from the durable Act log without result payloads", () => {
		const { store, home } = freshStore();
		const a = store.open({ sessionId: "s", goal: "run tool" });
		store.record(a.id, {
			type: "tool_operation",
			operation: {
				id: "op-1", toolCallId: "call-1", toolName: "Write",
				status: "running", version: 1, createdAt: 10, startedAt: 10,
			},
		});
		store.record(a.id, {
			type: "tool_operation",
			operation: {
				id: "op-1", toolCallId: "call-1", toolName: "Write",
				status: "completed", version: 2, createdAt: 10, startedAt: 10, finishedAt: 20,
				resultIsError: false, secretResult: "must-not-replay",
			},
		});
		const pkt = recoverExecution(restart(home), a.id)!;
		expect(pkt.operations).toEqual([{
			id: "op-1",
			toolCallId: "call-1",
			toolName: "Write",
			status: "completed",
			version: 2,
			createdAt: 10,
			startedAt: 10,
			finishedAt: 20,
			resultIsError: false,
		}]);
	});

	test("resumed packet version is the CAS base for the next Attempt", () => {
		const { store, home } = freshStore();
		const a = store.open({ sessionId: "s", goal: "g" });
		store.record(a.id); // v2
		store.record(a.id); // v3
		const pkt = recoverExecution(restart(home), a.id)!;
		expect(pkt.version).toBe(3);
		// A new Attempt basing its commit on the recovered version succeeds;
		// a stale one (v2) is refused.
		const store2 = restart(home);
		expect(() => store2.record(a.id, { by: "resumed" }, pkt.version)).not.toThrow();
		expect(() => store2.record(a.id, { by: "stale" }, 2)).toThrow();
	});
});



test("recovered running operations stay reconciliation-blocked regardless of tool name", () => {
	const base = {
		executionId: "act-1", sessionId: "session-1", objective: "inspect", status: "running" as const,
		version: 1, evidence: [], outcome: null, resumability: "resumable" as const, createdAt: 1, updatedAt: 1,
	};
	expect(shouldContinue({ ...base, operations: [{ id: "op-r", toolCallId: "r", toolName: "Read", status: "running", version: 1, createdAt: 1 }] })).toBe(false);
	expect(shouldContinue({ ...base, operations: [{ id: "op-w", toolCallId: "w", toolName: "Write", status: "running", version: 1, createdAt: 1 }] })).toBe(false);
});
