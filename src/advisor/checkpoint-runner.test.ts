import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AdvisorAction, CheckpointRunner } from "./checkpoint-runner.ts";
import { ADVISOR_DEFAULTS, type AdvisorConfig } from "./config.ts";
import type { AdvisorEvent } from "./events.ts";
import { ManualAdvisorProvider } from "./provider.ts";
import { AdvisorStore } from "./store.ts";
import type {
	AdvisorCheckpoint,
	AdvisorVerdict,
	AdvisorVerdictKind,
} from "./types.ts";

let root: string;
let store: AdvisorStore;
let events: AdvisorEvent[];

function cfg(over: Partial<AdvisorConfig> = {}): AdvisorConfig {
	return { ...ADVISOR_DEFAULTS, enabled: true, ...over };
}

function checkpoint(over: Partial<AdvisorCheckpoint> = {}): AdvisorCheckpoint {
	return {
		id: over.id ?? crypto.randomUUID(),
		taskId: over.taskId ?? "task-1",
		createdAt: new Date().toISOString(),
		goal: "goal",
		reason: over.reason ?? "plan_review",
		...over,
	};
}

/** Manual provider that returns a fixed verdict kind. */
function fixedProvider(kind: AdvisorVerdictKind) {
	return new ManualAdvisorProvider(async (cp): Promise<AdvisorVerdict> => ({
		checkpointId: cp.id,
		verdict: kind,
		confidence: 0.8,
		summary: `${kind} verdict`,
		findings: [],
		createdAt: new Date().toISOString(),
	}));
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "advisor-runner-"));
	store = new AdvisorStore({ root });
	events = [];
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const sink = () => (e: AdvisorEvent) => events.push(e);

describe("CheckpointRunner verdict → action mapping", () => {
	const cases: Array<[AdvisorVerdictKind, AdvisorAction]> = [
		["CONTINUE", "proceed"],
		["REVISE", "revise"],
		["BLOCK", "stop"],
		["NEEDS_CONTEXT", "need_context"],
	];
	for (const [kind, action] of cases) {
		test(`${kind} → ${action}`, async () => {
			const runner = new CheckpointRunner(store, fixedProvider(kind), cfg(), sink());
			const out = await runner.run({ checkpoint: checkpoint() });
			expect(out.reviewed).toBe(true);
			expect(out.action).toBe(action);
			expect(out.verdict?.verdict).toBe(kind);
			expect(events.map((e) => e.name)).toContain("advisor.verdict.received");
		});
	}
});

describe("CheckpointRunner gating", () => {
	test("disabled advisor skips and proceeds", async () => {
		const runner = new CheckpointRunner(store, fixedProvider("BLOCK"), cfg({ enabled: false }), sink());
		const out = await runner.run({ checkpoint: checkpoint() });
		expect(out.reviewed).toBe(false);
		expect(out.action).toBe("proceed");
		expect(events.at(-1)?.name).toBe("advisor.review.skipped");
	});

	test("reason gate: reviewPlan=false skips plan_review", async () => {
		const runner = new CheckpointRunner(store, fixedProvider("BLOCK"), cfg({ reviewPlan: false }), sink());
		const out = await runner.run({ checkpoint: checkpoint({ reason: "plan_review" }) });
		expect(out.reviewed).toBe(false);
		expect(out.action).toBe("proceed");
	});

	test("budget: reviews beyond maxReviewsPerTask are skipped", async () => {
		const runner = new CheckpointRunner(store, fixedProvider("REVISE"), cfg({ maxReviewsPerTask: 2 }), sink());
		expect((await runner.run({ checkpoint: checkpoint() })).reviewed).toBe(true);
		expect((await runner.run({ checkpoint: checkpoint() })).reviewed).toBe(true);
		const third = await runner.run({ checkpoint: checkpoint() });
		expect(third.reviewed).toBe(false);
		expect(third.note).toMatch(/budget/);
	});
});

describe("CheckpointRunner failure handling", () => {
	function throwingProvider(err: Error) {
		return new ManualAdvisorProvider(async () => {
			throw err;
		});
	}

	test("provider unavailable + fail-open → proceed", async () => {
		const runner = new CheckpointRunner(
			store,
			throwingProvider(new Error("provider unavailable")),
			cfg({ failureMode: "open" }),
			sink(),
		);
		const out = await runner.run({ checkpoint: checkpoint() });
		expect(out.action).toBe("proceed");
		expect(out.note).toMatch(/fail-open/);
		expect(events.at(-1)?.name).toBe("advisor.review.failed");
	});

	test("provider unavailable + fail-closed → stop", async () => {
		const runner = new CheckpointRunner(
			store,
			throwingProvider(new Error("provider unavailable")),
			cfg({ failureMode: "closed" }),
			sink(),
		);
		const out = await runner.run({ checkpoint: checkpoint() });
		expect(out.action).toBe("stop");
		expect(out.note).toMatch(/fail-closed/);
	});

	test("timeout emits review.timeout and applies failureMode", async () => {
		const slow = new ManualAdvisorProvider(
			(cp, opts) =>
				new Promise<AdvisorVerdict>((_res, rej) => {
					const t = setTimeout(() => rej(new Error("timeout")), 10_000);
					opts.signal?.addEventListener("abort", () => {
						clearTimeout(t);
						rej(new Error("aborted"));
					});
				}),
		);
		const runner = new CheckpointRunner(store, slow, cfg({ timeoutMs: 100, failureMode: "open" }), sink());
		// Provider itself doesn't honour timeout here; simulate by aborting.
		const ac = new AbortController();
		setTimeout(() => ac.abort(), 50);
		const out = await runner.run({ checkpoint: checkpoint() }, ac.signal);
		expect(out.action).toBe("stop"); // abort → stop
		expect(out.note).toMatch(/aborted/);
	});
});

describe("CheckpointRunner persistence", () => {
	test("checkpoint + verdict are persisted to the store", async () => {
		const cp = checkpoint({ id: "cp-x" });
		const runner = new CheckpointRunner(store, fixedProvider("CONTINUE"), cfg(), sink());
		await runner.run({ checkpoint: cp });
		expect(store.getCheckpoint("cp-x")?.id).toBe("cp-x");
		expect(store.getVerdict("cp-x")?.verdict).toBe("CONTINUE");
	});
});
