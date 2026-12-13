// A: real completion interception via the canonical CompletionGate interface.
// Proves the advisor gate returns valid CompletionGateDecisions that the engine
// (src/agent/engine.ts) already knows how to act on — retry (worker resumes) vs
// complete (task finishes). This is the production seam, not a wrapper.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CompletionGateContext } from "../evolution/types.ts";
import { CheckpointRunner } from "./checkpoint-runner.ts";
import { createAdvisorCompletionGate } from "./completion-gate.ts";
import { ADVISOR_DEFAULTS, type AdvisorConfig } from "./config.ts";
import { ManualAdvisorProvider } from "./provider.ts";
import { AdvisorStore } from "./store.ts";
import type { AdvisorVerdict, AdvisorVerdictKind } from "./types.ts";

let root: string;
let store: AdvisorStore;

function cfg(over: Partial<AdvisorConfig> = {}): AdvisorConfig {
	return { ...ADVISOR_DEFAULTS, enabled: true, ...over };
}
function fixed(kind: AdvisorVerdictKind) {
	return new ManualAdvisorProvider(async (cp): Promise<AdvisorVerdict> => ({
		checkpointId: cp.id,
		verdict: kind,
		confidence: 0.9,
		summary: `${kind}`,
		findings: kind === "REVISE" ? [{ severity: "warning", title: "fix X", recommendation: "do Y" }] : [],
		createdAt: new Date().toISOString(),
	}));
}
function throwing() {
	return new ManualAdvisorProvider(async () => {
		throw new Error("provider unavailable");
	});
}
function ctx(attempt = 0): CompletionGateContext {
	return { messages: [], attempt, stopReason: "end_turn" };
}
function gate(provider: ReturnType<typeof fixed>, c: AdvisorConfig, max = 2) {
	const runner = new CheckpointRunner(store, provider, c);
	return createAdvisorCompletionGate({ runner, goal: "goal", taskId: "t1", maxCorrectiveRetries: max });
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "advisor-gateadapter-"));
	store = new AdvisorStore({ root });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("createAdvisorCompletionGate (production seam)", () => {
	test("CONTINUE → action:complete (real completion allowed)", async () => {
		const d = await gate(fixed("CONTINUE"), cfg()).evaluate(ctx());
		expect(d.action).toBe("complete");
		if (d.action === "complete") expect(d.outcome).toBe("VERIFIED");
	});

	test("REVISE → action:retry with findings (worker resumes execution)", async () => {
		const d = await gate(fixed("REVISE"), cfg()).evaluate(ctx());
		expect(d.action).toBe("retry");
		if (d.action === "retry") {
			expect(d.evidence).toMatch(/REVISE/);
			expect(d.evidence).toMatch(/fix X/);
		}
	});

	test("BLOCK → retry while budget remains, then terminal BLOCKED", async () => {
		const g = gate(fixed("BLOCK"), cfg(), 1);
		expect((await g.evaluate(ctx(0))).action).toBe("retry"); // attempt 0 < max 1
		const terminal = await g.evaluate(ctx(1)); // attempt 1 >= max 1
		expect(terminal.action).toBe("complete");
		if (terminal.action === "complete") expect(terminal.outcome).toBe("BLOCKED");
	});

	test("advisor disabled → complete immediately (existing flow unchanged)", async () => {
		const d = await gate(fixed("BLOCK"), cfg({ enabled: false })).evaluate(ctx());
		expect(d.action).toBe("complete");
		if (d.action === "complete") expect(d.outcome).toBe("VERIFIED");
	});

	test("reviewCompletion=false → complete (reason gated off)", async () => {
		const d = await gate(fixed("BLOCK"), cfg({ reviewCompletion: false })).evaluate(ctx());
		expect(d.action).toBe("complete");
	});

	test("provider unavailable + fail-open → complete", async () => {
		const runner = new CheckpointRunner(store, throwing(), cfg({ failureMode: "open" }));
		const g = createAdvisorCompletionGate({ runner, goal: "g", taskId: "t1" });
		expect((await g.evaluate(ctx())).action).toBe("complete");
	});

	test("provider unavailable + fail-closed → retry (completion denied)", async () => {
		const runner = new CheckpointRunner(store, throwing(), cfg({ failureMode: "closed" }));
		const g = createAdvisorCompletionGate({ runner, goal: "g", taskId: "t1", maxCorrectiveRetries: 2 });
		expect((await g.evaluate(ctx(0))).action).toBe("retry");
	});

	test("gate reports the engine-required maxCorrectiveRetries", () => {
		const g = gate(fixed("CONTINUE"), cfg(), 3);
		expect(g.maxCorrectiveRetries).toBe(3);
	});

	test("collectCheckpointFields feeds worker evidence into the checkpoint", async () => {
		const runner = new CheckpointRunner(store, fixed("CONTINUE"), cfg());
		const g = createAdvisorCompletionGate({
			runner,
			goal: "g",
			taskId: "t1",
			collectCheckpointFields: () => ({ workerSummary: "did the thing", changedFiles: ["a.ts"] }),
		});
		const d = await g.evaluate(ctx());
		expect(d.action).toBe("complete");
		const cp = store.getCurrentCheckpoint();
		expect(cp?.workerSummary).toBe("did the thing");
		expect(cp?.changedFiles).toEqual(["a.ts"]);
		expect(cp?.reason).toBe("final_audit");
	});
});
