import { describe, expect, test } from "bun:test";
import {
	evaluateCompletion,
	isConversationalEvidence,
} from "./completion-gate.ts";
import type { CompletionEvidence } from "./types.ts";

describe("evaluateCompletion", () => {
	test("read-only authoritative tool evidence verifies without repository or test evidence", () => {
		const decision = evaluateCompletion({
			evidenceComplete: false,
			expectedMutation: false,
			mutations: [],
			tests: [{ name: "repository-tests", status: "not_applicable", required: false, durationMs: 0 }],
			userInputRequired: false,
			toolCallCount: 2,
			authoritativeToolEvidence: [{ sequence: 1, name: "wire_discover", resultHash: "peers" }],
			repository: { initialHead: null, currentHead: null },
		}, 0, 0);
		expect(decision.action).toBe("complete");
		if (decision.action === "complete") expect(decision.outcome).toBe("VERIFIED");
	});

	test("unsupported factual claim with a tool call is NOT conversational -> inconclusive, not VERIFIED", () => {
		const decision = evaluateCompletion({
			evidenceComplete: false,
			expectedMutation: false,
			mutations: [],
			tests: [{ name: "repository-tests", status: "not_applicable", required: false, durationMs: 0 }],
			userInputRequired: false,
			toolCallCount: 1,
			repository: { initialHead: null, currentHead: null },
		}, 0, 0);
		expect(decision.action).toBe("complete");
		if (decision.action === "complete") expect(decision.outcome).toBe("INCONCLUSIVE");
	});

	test("accepts a commit whose verified delta is a HEAD change", () => {
		const evidence: CompletionEvidence = {
			evidenceComplete: true,
			expectedMutation: true,
			mutations: [],
			tests: [{ name: "git status", status: "passed", required: true, durationMs: 1 }],
			userInputRequired: false,
			repository: {
				initialHead: "before",
				currentHead: "after",
			},
		};

		const decision = evaluateCompletion(evidence, 0, 0);

		expect(decision.action).toBe("complete");
		if (decision.action === "complete") {
			expect(decision.outcome).toBe("VERIFIED");
		}
	});

	test("uses only the latest explicitly identified check result", () => {
		const decision = evaluateCompletion({
			evidenceComplete: true,
			expectedMutation: true,
			mutations: [{ path: "src/evidence.ts", kind: "modified" }],
			tests: [
				{
					name: "bun run lint --write=false",
					status: "failed",
					required: true,
					durationMs: 1,
					checkId: "check:lint",
					scope: "PROJECT",
				},
				{
					name: "bun run lint --write=false",
					status: "passed",
					required: true,
					durationMs: 1,
					checkId: "check:lint",
					scope: "PROJECT",
				},
			],
			userInputRequired: false,
		}, 0, 0);

		expect(decision.action).toBe("complete");
		if (decision.action === "complete") {
			expect(decision.outcome).toBe("VERIFIED");
		}
	});

	test("pure conversational turn (no claims, no mutation, no tests) is VERIFIED", () => {
		const evidence: CompletionEvidence = {
			evidenceComplete: false,
			expectedMutation: false,
			mutations: [],
			tests: [{ name: "repository-tests", status: "not_applicable", required: false, durationMs: 0 }],
			userInputRequired: false,
			repository: {
				initialHead: null,
				currentHead: null,
			},
		};

		const decision = evaluateCompletion(evidence, 0, 0);

		expect(decision.action).toBe("complete");
		if (decision.action === "complete") {
			expect(decision.outcome).toBe("VERIFIED");
			expect(decision.evidence).toBe("");
		}
	});

	test("isConversationalEvidence is false when any test actually ran", () => {
		const evidence: CompletionEvidence = {
			evidenceComplete: true,
			expectedMutation: false,
			mutations: [],
			tests: [
				{ name: "repo-tests", status: "passed", required: true, durationMs: 5 },
				{ name: "lint", status: "not_applicable", required: false, durationMs: 0 },
			],
			userInputRequired: false,
			repository: { initialHead: null, currentHead: null },
		};
		expect(isConversationalEvidence(evidence)).toBe(false);

		const decision = evaluateCompletion(evidence, 0, 0);
		expect(decision.action).toBe("complete");
		if (decision.action === "complete") {
			expect(decision.outcome).toBe("VERIFIED");
			expect(decision.evidence).not.toBe("");
		}
	});

	test("claimed completion with NO work is not conversational -> retry", () => {
		const evidence: CompletionEvidence = {
			evidenceComplete: false,
			expectedMutation: false,
			mutations: [],
			tests: [{ name: "repository-tests", status: "not_applicable", required: false, durationMs: 0 }],
			userInputRequired: false,
			claimedCompletionWithoutWork: true,
			repository: { initialHead: "before", currentHead: "before" },
		};
		expect(isConversationalEvidence(evidence)).toBe(false);

		const decision = evaluateCompletion(evidence, 0, 2);
		expect(decision.action).toBe("retry");
	});

	test("a genuine conversational turn is still VERIFIED (no false retry)", () => {
		const evidence: CompletionEvidence = {
			evidenceComplete: false,
			expectedMutation: false,
			mutations: [],
			tests: [{ name: "repository-tests", status: "not_applicable", required: false, durationMs: 0 }],
			userInputRequired: false,
			claimedCompletionWithoutWork: false,
			repository: { initialHead: null, currentHead: null },
		};
		expect(isConversationalEvidence(evidence)).toBe(true);
		const decision = evaluateCompletion(evidence, 0, 2);
		expect(decision.action).toBe("complete");
	});

	test("does not treat an uninstrumented mutating tool turn as conversational", () => {
		const evidence: CompletionEvidence = {
			evidenceComplete: true,
			expectedMutation: false,
			mutations: [],
			tests: [{ name: "repository-tests", status: "not_applicable", required: false, durationMs: 0 }],
			toolCallCount: 1,
			sawMutatingTool: true,
			userInputRequired: false,
		};
		expect(isConversationalEvidence(evidence)).toBe(false);
	});

	test("read-only tool turn (Grep/Read/Glob) is NOT conversational (it called a tool)", () => {
		const evidence: CompletionEvidence = {
			evidenceComplete: true,
			expectedMutation: false,
			mutations: [],
			tests: [{ name: "repository-tests", status: "not_applicable", required: false, durationMs: 0 }],
			toolCallCount: 3,
			sawMutatingTool: false,
			userInputRequired: false,
		};
		expect(isConversationalEvidence(evidence)).toBe(false);
	});

	test("isConversationalEvidence is false when a mutation was expected", () => {
		const evidence: CompletionEvidence = {
			evidenceComplete: true,
			expectedMutation: true,
			mutations: [{ path: "src/a.ts", kind: "modified" }],
			tests: [{ name: "repo-tests", status: "not_applicable", required: false, durationMs: 0 }],
			userInputRequired: false,
			repository: { initialHead: "before", currentHead: "after" },
		};
		expect(isConversationalEvidence(evidence)).toBe(false);
	});
});

describe("agent continuation guard (progress ≠ final)", () => {
	const base: CompletionEvidence = {
		evidenceComplete: true,
		expectedMutation: false,
		mutations: [],
		tests: [
			{ name: "repository-tests", status: "not_applicable", required: false, durationMs: 0 },
		],
		userInputRequired: false,
		repository: { initialHead: null, currentHead: null },
	};

	// Case A — a progress/continuation statement must NOT finalize the turn; the
	// gate returns retry so the engine keeps executing in the same turn.
	test("A: continuation intent returns retry, not a Done receipt", () => {
		const d = evaluateCompletion({ ...base, continuationIntent: true }, 0, 2);
		expect(d.action).toBe("retry");
	});

	// Case B is exercised at the observer level (plan/inspection ≠ completion);
	// here we assert a continuation-intent turn is never treated as conversational.
	test("B: continuation intent is not a conversational (final) turn", () => {
		expect(isConversationalEvidence({ ...base, continuationIntent: true })).toBe(false);
	});

	// Case D — a genuine required-user-input blocker still finalizes as BLOCKED
	// even if continuation phrasing is present (a real blocker wins over retry).
	test("D: required user input finalizes as BLOCKED, not an endless retry", () => {
		const d = evaluateCompletion(
			{ ...base, userInputRequired: true, continuationIntent: true },
			0,
			2,
		);
		expect(d.action).toBe("complete");
		if (d.action === "complete") expect(d.outcome).toBe("BLOCKED");
	});

	// Case E — hard failure: continuation retries are bounded by the corrective
	// budget; once exhausted the gate stops with BLOCKED (never a false Done).
	test("E: exhausted continuation retries finalize as BLOCKED (never Done)", () => {
		const d = evaluateCompletion({ ...base, continuationIntent: true }, 2, 2);
		expect(d.action).toBe("complete");
		if (d.action === "complete") {
			expect(d.outcome).toBe("BLOCKED");
			expect(d.outcome).not.toBe("VERIFIED");
			expect(d.outcome).not.toBe("INCONCLUSIVE");
		}
	});

	// Case F — normal completion: a real conversational/finished turn (no
	// continuation intent) still finalizes exactly once as VERIFIED.
	test("F: a genuinely finished turn finalizes VERIFIED", () => {
		const d = evaluateCompletion({ ...base }, 0, 2);
		expect(d.action).toBe("complete");
		if (d.action === "complete") expect(d.outcome).toBe("VERIFIED");
	});

	test("continuation intent never yields the false 'Done, but could not verify' state", () => {
		for (const attempt of [0, 1, 2]) {
			const d = evaluateCompletion({ ...base, continuationIntent: true }, attempt, 2);
			if (d.action === "complete") {
				expect(d.outcome).not.toBe("INCONCLUSIVE");
				expect(d.evidence).not.toContain("could not be verified");
			}
		}
	});

	test("code mutation without passed checks forces retry when retries remain", () => {
		const evidence: CompletionEvidence = {
			evidenceComplete: true,
			expectedMutation: true,
			mutations: [{ path: "src/agent/query.ts", kind: "modified" }],
			tests: [],
			userInputRequired: false,
		};
		const decision = evaluateCompletion(evidence, 0, 2);
		expect(decision.action).toBe("retry");
		expect(decision.evidence).toContain("Code files were modified");
		expect(decision.evidence).toContain("no test, build, lint, or verification check was executed");
	});

	test("code mutation without passed checks fails closed when retries exhausted", () => {
		const evidence: CompletionEvidence = {
			evidenceComplete: true,
			expectedMutation: true,
			mutations: [{ path: "src/agent/query.ts", kind: "modified" }],
			tests: [],
			userInputRequired: false,
		};
		const decision = evaluateCompletion(evidence, 2, 2);
		expect(decision.action).toBe("complete");
		if (decision.action === "complete") {
			expect(decision.outcome).toBe("FAILED");
			expect(decision.evidence).toContain("Code files were modified");
		}
	});
});
