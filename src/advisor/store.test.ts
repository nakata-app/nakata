import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdvisorStore } from "./store.ts";
import type { AdvisorCheckpoint, AdvisorVerdict } from "./types.ts";

let root: string;
let store: AdvisorStore;

function checkpoint(over: Partial<AdvisorCheckpoint> = {}): AdvisorCheckpoint {
	return {
		id: over.id ?? crypto.randomUUID(),
		taskId: over.taskId ?? "task-1",
		createdAt: over.createdAt ?? new Date().toISOString(),
		goal: over.goal ?? "do the thing",
		reason: over.reason ?? "plan_review",
		...over,
	};
}

function verdict(checkpointId: string, over: Partial<AdvisorVerdict> = {}): AdvisorVerdict {
	return {
		checkpointId,
		verdict: over.verdict ?? "CONTINUE",
		confidence: over.confidence ?? 0.9,
		summary: over.summary ?? "looks fine",
		findings: over.findings ?? [],
		createdAt: over.createdAt ?? new Date().toISOString(),
		...over,
	};
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "advisor-store-"));
	store = new AdvisorStore({ root });
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("AdvisorStore", () => {
	test("createCheckpoint persists and is retrievable + current", () => {
		const cp = store.createCheckpoint(checkpoint({ id: "cp-1" }));
		expect(cp.id).toBe("cp-1");
		expect(store.getCheckpoint("cp-1")?.goal).toBe("do the thing");
		expect(store.getCurrentCheckpoint()?.id).toBe("cp-1");
	});

	test("getCurrentCheckpoint tracks the most recent", () => {
		store.createCheckpoint(checkpoint({ id: "cp-1" }));
		store.createCheckpoint(checkpoint({ id: "cp-2" }));
		expect(store.getCurrentCheckpoint()?.id).toBe("cp-2");
	});

	test("getCheckpoint returns undefined for unknown id", () => {
		expect(store.getCheckpoint("nope")).toBeUndefined();
	});

	test("submitVerdict stores a valid verdict", () => {
		store.createCheckpoint(checkpoint({ id: "cp-1" }));
		store.submitVerdict(verdict("cp-1", { verdict: "REVISE" }));
		expect(store.getVerdict("cp-1")?.verdict).toBe("REVISE");
	});

	test("submitVerdict rejects a stale/unknown checkpoint", () => {
		expect(() => store.submitVerdict(verdict("ghost"))).toThrow(/unknown checkpoint/);
	});

	test("duplicate verdict submit is idempotent (last write wins, no throw)", () => {
		store.createCheckpoint(checkpoint({ id: "cp-1" }));
		store.submitVerdict(verdict("cp-1", { verdict: "CONTINUE" }));
		store.submitVerdict(verdict("cp-1", { verdict: "CONTINUE" }));
		expect(store.getVerdict("cp-1")?.verdict).toBe("CONTINUE");
	});

	test("waitForVerdict resolves fast-path when already present", async () => {
		store.createCheckpoint(checkpoint({ id: "cp-1" }));
		store.submitVerdict(verdict("cp-1", { verdict: "BLOCK" }));
		const v = await store.waitForVerdict("cp-1", { timeoutMs: 1000 });
		expect(v.verdict).toBe("BLOCK");
	});

	test("waitForVerdict resolves when verdict arrives later", async () => {
		store.createCheckpoint(checkpoint({ id: "cp-1" }));
		setTimeout(() => store.submitVerdict(verdict("cp-1", { verdict: "NEEDS_CONTEXT" })), 200);
		const v = await store.waitForVerdict("cp-1", { timeoutMs: 3000 });
		expect(v.verdict).toBe("NEEDS_CONTEXT");
	});

	test("waitForVerdict rejects on timeout without deadlock", async () => {
		store.createCheckpoint(checkpoint({ id: "cp-1" }));
		await expect(store.waitForVerdict("cp-1", { timeoutMs: 250 })).rejects.toThrow(/timeout/);
	});

	test("waitForVerdict rejects on abort", async () => {
		store.createCheckpoint(checkpoint({ id: "cp-1" }));
		const ac = new AbortController();
		setTimeout(() => ac.abort(), 100);
		await expect(
			store.waitForVerdict("cp-1", { timeoutMs: 5000, signal: ac.signal }),
		).rejects.toThrow(/aborted/);
	});

	test("a new store instance on same root reads persisted state", () => {
		store.createCheckpoint(checkpoint({ id: "cp-1" }));
		store.submitVerdict(verdict("cp-1"));
		const reopened = new AdvisorStore({ root });
		expect(reopened.getCheckpoint("cp-1")?.id).toBe("cp-1");
		expect(reopened.getVerdict("cp-1")?.verdict).toBe("CONTINUE");
	});
});

// ── R1: lock lifecycle / deadlock-freedom ────────────────────────────────────
describe("AdvisorStore lock lifecycle (R1: no deadlock)", () => {
	test("submitVerdict (takes lock) succeeds WHILE waitForVerdict is polling", async () => {
		store.createCheckpoint(checkpoint({ id: "cp-1" }));
		// Start waiting BEFORE the verdict exists. If waitForVerdict held the
		// dir-lock across the wait, this submitVerdict (which needs the same lock)
		// would block until timeout and the whole thing would deadlock/timeout.
		const waitP = store.waitForVerdict("cp-1", { timeoutMs: 3000 });
		// Submit from a separate store instance to mimic another process/agent.
		const writer = new AdvisorStore({ root });
		await new Promise((r) => setTimeout(r, 120)); // let the poller be mid-wait
		const t0 = Date.now();
		writer.submitVerdict(verdict("cp-1", { verdict: "REVISE" }));
		const writeMs = Date.now() - t0;
		const v = await waitP;
		expect(v.verdict).toBe("REVISE");
		// The write must complete quickly (short lock), not wait out the poll.
		expect(writeMs).toBeLessThan(1000);
	});

	test("many concurrent submits/reads never deadlock", async () => {
		for (let i = 0; i < 5; i++) store.createCheckpoint(checkpoint({ id: `cp-${i}` }));
		const writer = new AdvisorStore({ root });
		const waits = Array.from({ length: 5 }, (_, i) =>
			store.waitForVerdict(`cp-${i}`, { timeoutMs: 3000 }),
		);
		await new Promise((r) => setTimeout(r, 80));
		for (let i = 0; i < 5; i++) writer.submitVerdict(verdict(`cp-${i}`));
		const results = await Promise.all(waits);
		expect(results.map((r) => r.verdict)).toEqual([
			"CONTINUE", "CONTINUE", "CONTINUE", "CONTINUE", "CONTINUE",
		]);
	});
});

// ── R6: concurrent checkpoints are deterministic ─────────────────────────────
describe("AdvisorStore concurrent checkpoints (R6)", () => {
	test("a late verdict for an OLD checkpoint does not unblock a wait on a NEWER one", async () => {
		store.createCheckpoint(checkpoint({ id: "cp-old" }));
		store.createCheckpoint(checkpoint({ id: "cp-new" })); // now current
		expect(store.getCurrentCheckpoint()?.id).toBe("cp-new");
		// Worker is waiting on the NEW checkpoint.
		const waitNew = store.waitForVerdict("cp-new", { timeoutMs: 400 });
		// A stale advisor answers the OLD checkpoint.
		store.submitVerdict(verdict("cp-old", { verdict: "CONTINUE" }));
		// The new wait must NOT be unblocked by the old verdict; it times out.
		await expect(waitNew).rejects.toThrow(/timeout/);
		// And the old verdict is still correctly recorded against cp-old only.
		expect(store.getVerdict("cp-old")?.verdict).toBe("CONTINUE");
		expect(store.getVerdict("cp-new")).toBeUndefined();
	});
});
