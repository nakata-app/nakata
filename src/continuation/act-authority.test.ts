// M4: continuation policy reads AUTHORITATIVE Act state. Proves the Act→
// CompletionState mapping keeps FAILED and INCONCLUSIVE distinct, never treats
// running/suspended as success, and that Act wins over legacy DONE/prose hints
// while a legacy (no-Act) session still falls back cleanly.

import { describe, expect, test } from "bun:test";
import {
	completionFromAct,
	resolveAutonomousCompletion,
	decideContinuation,
	type ActCompletionView,
	type CompletionState,
	type LoopPolicyState,
} from "./controller.ts";

const loop = (over: Partial<LoopPolicyState> = {}): LoopPolicyState => ({
	active: true,
	autonomous: true,
	iterations: 0,
	maxIterations: 200,
	intervalMs: null,
	checkpoint: false,
	phase: "main",
	prompt: "keep going",
	...over,
});

describe("completionFromAct — semantic matrix (FAILED ≠ INCONCLUSIVE)", () => {
	const cases: Array<[ActCompletionView, CompletionState]> = [
		[{ status: "verified", outcome: "VERIFIED" }, "completed"],
		[{ status: "failed", outcome: "FAILED" }, "failed"],
		[{ status: "failed", outcome: "INCONCLUSIVE" }, "running"], // NOT failure
		[{ status: "running", outcome: null }, "running"],
		[{ status: "suspended", outcome: null }, "running"],
		[{ status: "cancelled", outcome: null }, "failed"],
	];
	for (const [act, expected] of cases) {
		test(`${act.status}/${act.outcome} → ${expected}`, () => {
			expect(completionFromAct(act)).toBe(expected);
		});
	}

	test("INCONCLUSIVE is NOT collapsed into failed", () => {
		expect(completionFromAct({ status: "failed", outcome: "INCONCLUSIVE" })).not.toBe("failed");
		expect(completionFromAct({ status: "failed", outcome: "FAILED" })).toBe("failed");
	});

	test("running/suspended can never be mistaken for success", () => {
		expect(completionFromAct({ status: "running", outcome: null })).not.toBe("completed");
		expect(completionFromAct({ status: "suspended", outcome: null })).not.toBe("completed");
	});
});

describe("resolveAutonomousCompletion — Act wins; legacy fallback", () => {
	test("Act present + VERIFIED → completed, even if DONE sentinel is false", () => {
		expect(
			resolveAutonomousCompletion(
				{ status: "verified", outcome: "VERIFIED" },
				{ doneSentinel: false },
			),
		).toBe("completed");
	});

	test("Act present + running → running, even if DONE sentinel says done (Act wins)", () => {
		expect(
			resolveAutonomousCompletion(
				{ status: "running", outcome: null },
				{ doneSentinel: true },
			),
		).toBe("running"); // prose/DONE cannot override a running Act
	});

	test("no Act (legacy) → DONE sentinel hint decides", () => {
		expect(resolveAutonomousCompletion(null, { doneSentinel: true })).toBe("completed");
		expect(resolveAutonomousCompletion(null, { doneSentinel: false })).toBe("running");
	});

	test("no Act + lifecycle goalSatisfied hint → completed", () => {
		expect(resolveAutonomousCompletion(null, { lifecycleGoalSatisfied: true })).toBe("completed");
	});
});

describe("decideContinuation with Act-derived completion (end-to-end policy)", () => {
	test("VERIFIED Act → stop the autonomous unit", () => {
		const d = decideContinuation({
			busy: false,
			hasQueuedWork: false,
			goal: null,
			loop: loop(),
			autonomousCompletion: completionFromAct({ status: "verified", outcome: "VERIFIED" }),
		});
		expect(d.kind).toBe("stop");
		if (d.kind === "stop") expect(d.completion).toBe("completed");
	});

	test("FAILED Act → stop failed (existing failure policy)", () => {
		const d = decideContinuation({
			busy: false,
			hasQueuedWork: false,
			goal: null,
			loop: loop(),
			autonomousCompletion: completionFromAct({ status: "failed", outcome: "FAILED" }),
		});
		expect(d.kind).toBe("stop");
		if (d.kind === "stop") expect(d.completion).toBe("failed");
	});

	test("INCONCLUSIVE Act → another BOUNDED autonomous turn (continue), not failure", () => {
		const d = decideContinuation({
			busy: false,
			hasQueuedWork: false,
			goal: null,
			loop: loop({ iterations: 3 }),
			autonomousCompletion: completionFromAct({ status: "failed", outcome: "INCONCLUSIVE" }),
		});
		expect(d.kind).toBe("continue");
		if (d.kind === "continue") expect(d.via).toBe("autonomous");
	});

	test("INCONCLUSIVE cannot loop forever: iteration cap still stops it", () => {
		const d = decideContinuation({
			busy: false,
			hasQueuedWork: false,
			goal: null,
			loop: loop({ iterations: 200, maxIterations: 200 }),
			autonomousCompletion: completionFromAct({ status: "failed", outcome: "INCONCLUSIVE" }),
		});
		expect(d.kind).toBe("stop"); // bound wins over inconclusive-continue
		if (d.kind === "stop") expect(d.reason).toContain("safety limit");
	});

	test("running Act → continue (not mistaken for done)", () => {
		const d = decideContinuation({
			busy: false,
			hasQueuedWork: false,
			goal: null,
			loop: loop({ iterations: 1 }),
			autonomousCompletion: completionFromAct({ status: "running", outcome: null }),
		});
		expect(d.kind).toBe("continue");
	});
});
