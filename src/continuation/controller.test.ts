import { describe, expect, test } from "bun:test";
import {
	decideContinuation,
	deriveCompletionState,
	type ContinuationInputs,
	type GoalPolicyState,
	type LoopPolicyState,
} from "./controller.ts";

const goal = (over: Partial<GoalPolicyState> = {}): GoalPolicyState => ({
	active: true,
	paused: false,
	...over,
});

const loop = (over: Partial<LoopPolicyState> = {}): LoopPolicyState => ({
	active: true,
	autonomous: false,
	iterations: 0,
	maxIterations: 200,
	intervalMs: null,
	checkpoint: false,
	phase: "main",
	prompt: "keep going",
	...over,
});

const base = (over: Partial<ContinuationInputs> = {}): ContinuationInputs => ({
	busy: false,
	hasQueuedWork: false,
	goal: null,
	loop: null,
	autonomousCompletion: null,
	...over,
});

describe("decideContinuation — deterministic precedence", () => {
	test("busy → stop (never act mid-turn)", () => {
		const d = decideContinuation(base({ busy: true, loop: loop({ autonomous: true }) }));
		expect(d.kind).toBe("stop");
	});

	test("queued user work beats autonomous continuation", () => {
		const d = decideContinuation(
			base({ hasQueuedWork: true, loop: loop({ autonomous: true }) }),
		);
		expect(d.kind).toBe("waitForUser");
	});

	test("active goal → runGoalCheck (goal owns goal continuation)", () => {
		const d = decideContinuation(base({ goal: goal(), loop: loop() }));
		expect(d.kind).toBe("runGoalCheck");
	});

	test("paused goal does NOT run the judge; loop takes over", () => {
		const d = decideContinuation(base({ goal: goal({ paused: true }), loop: loop() }));
		expect(d.kind).toBe("continue");
		if (d.kind === "continue") expect(d.via).toBe("loop");
	});

	test("goal + loop coexist: goal check wins, loop does not also fire (P1c)", () => {
		// The old if/else let goal SUPPRESS the loop silently. Now it is an
		// explicit, deterministic precedence — goal check runs, exactly once.
		const d = decideContinuation(
			base({ goal: goal(), loop: loop({ autonomous: true, iterations: 5 }) }),
		);
		expect(d.kind).toBe("runGoalCheck");
	});

	test("nothing active → waitForUser", () => {
		expect(decideContinuation(base()).kind).toBe("waitForUser");
	});
});

describe("decideContinuation — autonomous loop", () => {
	test("not complete, under cap → continue via autonomous", () => {
		const d = decideContinuation(base({ loop: loop({ autonomous: true, iterations: 3 }) }));
		expect(d.kind).toBe("continue");
		if (d.kind === "continue") {
			expect(d.via).toBe("autonomous");
			expect(d.prompt).toBe("keep going");
		}
	});

	test("completion=completed → stop (structured signal, not DONE string)", () => {
		const d = decideContinuation(
			base({ loop: loop({ autonomous: true }), autonomousCompletion: "completed" }),
		);
		expect(d.kind).toBe("stop");
		if (d.kind === "stop") expect(d.completion).toBe("completed");
	});

	test("completion=failed → stop failed", () => {
		const d = decideContinuation(
			base({ loop: loop({ autonomous: true }), autonomousCompletion: "failed" }),
		);
		expect(d).toEqual({ kind: "stop", reason: "autonomous run failed", completion: "failed" });
	});

	test("completion=blocked → blocked", () => {
		const d = decideContinuation(
			base({ loop: loop({ autonomous: true }), autonomousCompletion: "blocked" }),
		);
		expect(d.kind).toBe("blocked");
	});

	test("completion=waiting_for_user → waitForUser", () => {
		const d = decideContinuation(
			base({ loop: loop({ autonomous: true }), autonomousCompletion: "waiting_for_user" }),
		);
		expect(d.kind).toBe("waitForUser");
	});

	test("iteration cap reached → stop (safety limit still enforced)", () => {
		const d = decideContinuation(
			base({ loop: loop({ autonomous: true, iterations: 200, maxIterations: 200 }) }),
		);
		expect(d.kind).toBe("stop");
		if (d.kind === "stop") expect(d.reason).toContain("safety limit");
	});
});

describe("decideContinuation — /loop variants", () => {
	test("when-idle loop → continue via loop", () => {
		const d = decideContinuation(base({ loop: loop({ intervalMs: null }) }));
		expect(d.kind).toBe("continue");
		if (d.kind === "continue") expect(d.via).toBe("loop");
	});

	test("interval loop → stop at boundary (timer re-fires it)", () => {
		const d = decideContinuation(base({ loop: loop({ intervalMs: 5000 }) }));
		expect(d.kind).toBe("stop");
		if (d.kind === "stop") expect(d.completion).toBe("running");
	});

	test("checkpoint loop → continue via loop (next phase)", () => {
		const d = decideContinuation(base({ loop: loop({ checkpoint: true }) }));
		expect(d.kind).toBe("continue");
	});
});

describe("deriveCompletionState — DONE sentinel is one signal, not the authority", () => {
	test("no evidence → running", () => {
		expect(deriveCompletionState({})).toBe("running");
	});

	test("DONE sentinel alone → completed", () => {
		expect(deriveCompletionState({ doneSentinel: true })).toBe("completed");
	});

	test("lifecycle goalSatisfied → completed (without any sentinel)", () => {
		expect(deriveCompletionState({ lifecycleGoalSatisfied: true })).toBe("completed");
	});

	test("explicit failed beats a DONE sentinel", () => {
		expect(deriveCompletionState({ doneSentinel: true, explicit: "failed" })).toBe("failed");
	});

	test("explicit blocked/waiting are honored", () => {
		expect(deriveCompletionState({ explicit: "blocked" })).toBe("blocked");
		expect(deriveCompletionState({ explicit: "waiting_for_user" })).toBe("waiting_for_user");
	});

	test("explicit completed → completed", () => {
		expect(deriveCompletionState({ explicit: "completed" })).toBe("completed");
	});
});
