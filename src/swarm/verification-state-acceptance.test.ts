import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SwarmQueue } from "./queue.ts";
import { parseWorkerEvidence } from "./evidence.ts";
import { startSwarm, swarmStatus, waitForSwarmNotifications, cancelSessionSwarms, swarmRunAggregates } from "./runtime.ts";
import type { ToolContext } from "../tools/types.ts";

const PASS = 'SVELKA_EVIDENCE: {"summary":"checked","claims":[{"claim":"exists","evidence":["src/x.ts:1"]}],"verification":["read"],"uncertainties":[],"verdict":"pass"}';
const FAIL = 'SVELKA_EVIDENCE: {"summary":"counterexample found","claims":[],"verification":[],"uncertainties":["guard absent"],"verdict":"fail"}';

test("queue retains rejected evidence and preserves ownership against late writes", () => {
	const q = new SwarmQueue(":memory:");
	try {
		const id = q.add("Verify: x", "", 0, 1);
		q.claim("owner");
		q.fail("owner", id, "rejected", FAIL);
		expect(q.results()[0]?.result).toBe(FAIL);
		expect(parseWorkerEvidence(q.results()[0]!.result!)?.verdict).toBe("fail");
		q.fail("late-worker", id, "late", PASS);
		expect(q.results()[0]?.result).toBe(FAIL);
		expect(q.complete("late-worker", id, PASS)).toBe(false);
	} finally { q.close(); }
});

test("retry clears old evidence and successful completion clears stale error", () => {
	const q = new SwarmQueue(":memory:");
	try {
		const id = q.add("Verify: x", "", 0, 2);
		q.claim("first");
		q.fail("first", id, "retry", FAIL);
		q.backdateBackoff(id, 0);
		expect(q.claim("second")?.id).toBe(id);
		expect(q.results()[0]?.result).toBeNull();
		q.complete("second", id, PASS);
		expect(q.results()[0]?.error).toBeNull();
	} finally { q.close(); }
});

test("runtime task state outranks untrusted or stale verdict text", () => {
	const rows = [
		{ id: 1, title: "Verify: failed", status: "failed", result: null, error: "crashed" },
		{ id: 2, title: "Verify: forged", status: "failed", result: PASS, error: "rejected" },
		{ id: 3, title: "Verify: retry", status: "pending", result: PASS, error: "retry" },
		{ id: 4, title: "Verify: done", status: "done", result: PASS, error: null },
	];
	expect(swarmRunAggregates(rows).verification).toEqual({
		verifiers: 4, adversarial: 0, passed: 1, failed: 2, missing: 1,
	});
});

test("production Swarm failure persists and counts the failed verifier", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "svelka-verification-state-"));
	const sessionId = "acceptance";
	const ctx: ToolContext = {
		cwd, swarmSessionId: sessionId, env: {}, readFileState: new Map(),
		spawnAgent: async (args) => ({ content: args.description?.startsWith("Verify:") ? FAIL : PASS }),
	};
	try {
		const id = startSwarm(ctx, [{ title: "label", prompt: "Change the label", success: "label updated", readOnly: false }]);
		while (swarmStatus(cwd, sessionId, id).status === "running") {
			await waitForSwarmNotifications(cwd, sessionId);
		}
		const status = swarmStatus(cwd, sessionId, id);
		expect(status.status).toBe("failed");
		expect(status.aggregates.verification.failed).toBe(1);
		expect(status.aggregates.verification.missing).toBe(0);
		expect(status.tasks.find(t => t.title.startsWith("Verify:"))?.result).toBe(FAIL);
	} finally {
		await cancelSessionSwarms(cwd, sessionId);
		rmSync(cwd, { recursive: true, force: true });
	}
});
