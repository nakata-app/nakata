import { describe, expect, test } from "bun:test";
import {
	advanceExecution,
	executionEventFor,
	type AttemptResult,
} from "./execution.ts";

const running = { status: "running" as const, version: 3 };
function attempt(over: Partial<AttemptResult> & { kind: AttemptResult["kind"] }): AttemptResult {
	return { baseVersion: 3, ...over };
}

describe("advanceExecution — runtime transition authority (V1)", () => {
	test("MODEL STOPPED != COMPLETED: no_transition continues", () => {
		expect(advanceExecution(running, attempt({ kind: "no_transition" }))).toEqual({
			op: "continue",
			reason: "no_transition",
		});
	});

	test("tool_progress continues (unfinished work survives the Attempt)", () => {
		expect(advanceExecution(running, attempt({ kind: "tool_progress" })).op).toBe("continue");
	});

	test("COMPLETION IS RUNTIME-OWNED: verified with evidence closes verified", () => {
		expect(
			advanceExecution(running, attempt({ kind: "verified_completion", evidence: ["mutations: 1", "checks-passed: 1"] })),
		).toEqual({ op: "close", status: "verified", evidence: ["mutations: 1", "checks-passed: 1"] });
	});

	test("verified WITHOUT evidence is not a real completion: keeps running", () => {
		expect(advanceExecution(running, attempt({ kind: "verified_completion", evidence: [] })).op).toBe("continue");
	});

	test("WAITING != COMPLETED: waiting suspends (nonterminal)", () => {
		const t = advanceExecution(running, attempt({ kind: "waiting", detail: "needs prod credential" }));
		expect(t.op).toBe("suspend");
	});

	test("failed closes failed", () => {
		expect(advanceExecution(running, attempt({ kind: "failed", detail: "required test failed" }))).toEqual({
			op: "close",
			status: "failed",
			detail: "required test failed",
		});
	});

	test("CRASH/ERROR != SUCCESS: provider_error continues, never verified", () => {
		const t = advanceExecution(running, attempt({ kind: "provider_error" }));
		expect(t.op).toBe("continue");
		expect(t).not.toMatchObject({ op: "close", status: "verified" });
	});

	test("BUDGET EXHAUSTION != SUCCESS: guard_exhausted closes failed, never verified", () => {
		const t = advanceExecution(running, attempt({ kind: "guard_exhausted" }));
		expect(t).toMatchObject({ op: "close", status: "failed" });
	});

	test("cancellation cancels", () => {
		expect(advanceExecution(running, attempt({ kind: "cancelled" })).op).toBe("cancel");
	});

	test("STALE WORKER: base version behind committed version -> stale (no overwrite)", () => {
		const t = advanceExecution({ status: "running", version: 5 }, attempt({ kind: "verified_completion", baseVersion: 3, evidence: ["x"] }));
		expect(t).toEqual({ op: "stale" });
	});

	test("equal base version is NOT stale (may commit)", () => {
		const t = advanceExecution({ status: "running", version: 3 }, attempt({ kind: "verified_completion", baseVersion: 3, evidence: ["x"] }));
		expect(t.op).toBe("close");
	});

	test("TERMINAL IS TERMINAL: any result against a terminal Execution -> stale (ignored)", () => {
		for (const status of ["verified", "failed", "cancelled"] as const) {
			expect(advanceExecution({ status, version: 9 }, attempt({ kind: "no_transition", baseVersion: 9 }))).toEqual({ op: "stale" });
		}
	});

	test("suspended Execution can still be advanced (e.g. resumed then continues)", () => {
		const t = advanceExecution({ status: "suspended", version: 4 }, attempt({ kind: "tool_progress", baseVersion: 4 }));
		expect(t.op).toBe("continue");
	});
});

describe("executionEventFor — observability mapping", () => {
	test("maps each transition to an internal event", () => {
		expect(executionEventFor({ op: "continue", reason: "no_transition" })).toBe("execution_continuing");
		expect(executionEventFor({ op: "suspend" })).toBe("execution_waiting");
		expect(executionEventFor({ op: "cancel" })).toBe("execution_cancelled");
		expect(executionEventFor({ op: "close", status: "verified", evidence: ["x"] })).toBe("execution_completed");
		expect(executionEventFor({ op: "close", status: "failed" })).toBe("execution_failed");
		expect(executionEventFor({ op: "stale" })).toBe("attempt_finished");
	});
});
