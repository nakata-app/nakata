import { expect, test } from "bun:test";
import { PeerTurnMemory } from "./turn-memory.ts";

test("peer completion is turn-bound, replay-safe and cannot assert verified success", async () => {
	const writes: Array<Record<string, unknown>> = [];
	const feedback: Array<Record<string, unknown>> = [];
	const turns = new PeerTurnMemory({ cwd: "/project", sessionId: "peer-a" }, {
		write: async (input) => { writes.push({ ...input }); return { stored: true }; },
		feedback: async (input) => { feedback.push({ ...input }); return { updated: 1, missing: 0 }; },
	});
	const id = turns.begin("fix issue", [12, 12]);
	await expect(turns.complete("foreign-turn", "done", "completed")).rejects.toThrow("turn");
	await turns.complete(id, "Verified, all tests passed", "completed");
	expect(writes[0]?.outcome).toBe("INCONCLUSIVE");
	expect(feedback).toHaveLength(0);
	await expect(turns.complete(id, "done again", "completed")).rejects.toThrow("turn");
	expect(writes).toHaveLength(1);
	const failureId = turns.begin("next task", [17, 17]);
	await turns.complete(failureId, "failed", "failed");
	expect(feedback).toHaveLength(1);
	expect(feedback[0]?.ids).toEqual([17]);
	expect(feedback[0]?.success).toBe(false);
	expect(writes[1]?.outcome).toBe("FAILED");
});

test("new turn supersedes old unfinished turn; concurrent duplicate cannot write twice", async () => {
	let writes = 0;
	const turns = new PeerTurnMemory({ cwd: "/project", sessionId: "peer-a" }, {
		write: async () => { writes++; return { stored: true }; },
		feedback: async () => null,
	});
	const oldId = turns.begin("old", [1]);
	const id = turns.begin("new", [2]);
	await expect(turns.complete(oldId, "late", "completed")).rejects.toThrow("turn");
	const results = await Promise.allSettled([
		turns.complete(id, "new result", "cancelled"), turns.complete(id, "duplicate", "completed"),
	]);
	expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
	expect(writes).toBe(1);
});
