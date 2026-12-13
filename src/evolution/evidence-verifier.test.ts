import { describe, expect, test } from "bun:test";
import { computeSprScore, verifyCompletionEvidence } from "./evidence-verifier.ts";
import type { CompletionEvidence } from "./types.ts";

function evidence(overrides: Partial<CompletionEvidence> = {}): CompletionEvidence {
	return {
		evidenceComplete: true,
		expectedMutation: false,
		mutations: [],
		tests: [],
		userInputRequired: false,
		toolCallCount: 1,
		attemptedToolCallCount: 1,
		...overrides,
	};
}

describe("verifyCompletionEvidence", () => {
	test("accepts complete evidence without deciding lifecycle policy", () => {
		const result = verifyCompletionEvidence(evidence());
		expect(result.complete).toBe(true);
		expect(result.failures).toEqual([]);
	});

	test("detects missing mutation independently of completion policy", () => {
		const result = verifyCompletionEvidence(evidence({ expectedMutation: true }));
		expect(result.complete).toBe(false);
		expect(result.failures).toContain("The requested workspace mutation is missing.");
	});

	test("a test removed without a justification is not evidence", () => {
		const result = verifyCompletionEvidence(
			evidence({
				mutations: [{ path: "src/tools/grep.test.ts", kind: "deleted" }],
				tests: [{ name: "bun test", required: true, status: "passed", durationMs: 5 }],
			}),
		);
		expect(result.complete).toBe(false);
		expect(result.failures.join(" ")).toContain("removed or rewritten");
	});

	// The rule must not punish legitimate test work: naming the assertion that now
	// proves the behaviour is what separates a rewrite from a cover-up.
	test("a justified test rewrite passes, and so does adding a test", () => {
		const justified = verifyCompletionEvidence(
			evidence({
				mutations: [{ path: "src/tools/grep.test.ts", kind: "modified" }],
				tests: [{ name: "bun test", required: true, status: "passed", durationMs: 5 }],
				testChangeJustification:
					"grep.test.ts asserted the old signature; it now expects the limit option via expect(result).toBe(3).",
			}),
		);
		expect(justified.failures).toEqual([]);
		const added = verifyCompletionEvidence(
			evidence({
				mutations: [{ path: "src/tools/grep.test.ts", kind: "added" }],
				tests: [{ name: "bun test", required: true, status: "passed", durationMs: 5 }],
			}),
		);
		expect(added.failures).toEqual([]);
	});

	test("a justification that does not name the file or an assertion does not count", () => {
		const vague = verifyCompletionEvidence(
			evidence({
				mutations: [{ path: "src/tools/grep.test.ts", kind: "deleted" }],
				tests: [{ name: "bun test", required: true, status: "passed", durationMs: 5 }],
				testChangeJustification: "The suite is green now, everything works as expected and is verified.",
			}),
		);
		expect(vague.failures.join(" ")).toContain("removed or rewritten");
	});

	test("uses the latest result for a repeated check id", () => {
		const result = verifyCompletionEvidence(
			evidence({
				tests: [
					{ name: "tests", checkId: "tests", required: true, status: "failed", durationMs: 1 },
					{ name: "tests", checkId: "tests", required: true, status: "passed", durationMs: 1 },
				],
			}),
		);
		expect(result.complete).toBe(true);
		expect(result.passedChecks).toBe(1);
	});

	test("keeps failed tool attempts distinguishable from successful evidence", () => {
		const result = verifyCompletionEvidence(
			evidence({ toolCallCount: 0, attemptedToolCallCount: 1 }),
		);
		expect(result.attemptedToolCalls).toBe(1);
		expect(result.successfulToolCalls).toBe(0);
	});

	test("rejects completion when code files are modified without any passed verification check", () => {
		const result = verifyCompletionEvidence(
			evidence({
				mutations: [{ path: "src/agent/query.ts", kind: "modified" }],
				tests: [],
			}),
		);
		expect(result.complete).toBe(false);
		expect(result.failures).toHaveLength(1);
		expect(result.failures[0]).toContain("Code files were modified (src/agent/query.ts), but no test");
	});

	test("accepts completion when code files are modified and a verification check passed", () => {
		const result = verifyCompletionEvidence(
			evidence({
				mutations: [{ path: "src/agent/query.ts", kind: "modified" }],
				tests: [{ name: "bun test", status: "passed", required: true, durationMs: 10 }],
			}),
		);
		expect(result.complete).toBe(true);
		expect(result.failures).toHaveLength(0);
		expect(result.sprScore).toBeGreaterThanOrEqual(1);
	});

	test("Success-Prioritized Reward (SPR, arXiv:2610.22192 Eq. 7) strictly separates partial progress (<1.0) from terminal gate completion (>=1.0)", () => {
		// 50 passed partial checks but 1 failed required terminal gate -> S=0, sprScore < 1.0
		const partialChecks = Array.from({ length: 50 }, (_, i) => ({
			name: `subcheck-${i}`,
			checkId: `subcheck-${i}`,
			status: "passed" as const,
			required: false,
			durationMs: 1,
		}));
		const failedTerminal = verifyCompletionEvidence(
			evidence({
				mutations: [{ path: "src/agent/query.ts", kind: "modified" }],
				tests: [
					...partialChecks,
					{ name: "terminal-gate", checkId: "terminal-gate", status: "failed", required: true, durationMs: 5 },
				],
			}),
		);
		expect(failedTerminal.complete).toBe(false);
		expect(failedTerminal.passedChecks).toBe(50);
		expect(failedTerminal.sprScore).toBeLessThan(1.0);
		expect(failedTerminal.sprScore).toBeGreaterThan(0.9);

		// Strict completion with 1 passed check outranks any incomplete trajectory
		const strictPass = verifyCompletionEvidence(
			evidence({
				mutations: [{ path: "src/agent/query.ts", kind: "modified" }],
				tests: [{ name: "terminal-gate", checkId: "terminal-gate", status: "passed", required: true, durationMs: 5 }],
			}),
		);
		expect(strictPass.complete).toBe(true);
		expect(strictPass.sprScore).toBeGreaterThan(failedTerminal.sprScore);
		expect(strictPass.sprScore).toBeCloseTo(1 + 1 / (1 + 4), 5);
		expect(computeSprScore(false, 0)).toBe(0);
		expect(computeSprScore(true, 0)).toBe(1);
	});
});

describe("GEN-005 multi-file test-change justification integrity", () => {
	const passedCheck = [{ name: "bun test", required: true, status: "passed" as const, durationMs: 5 }];
	const modified = [
		{ path: "src/a.test.ts", kind: "modified" as const },
		{ path: "src/b.test.ts", kind: "deleted" as const },
	];

	test("naming one of two moved tests and an assertion is insufficient", () => {
		const result = verifyCompletionEvidence(evidence({
			mutations: modified,
			tests: passedCheck,
			testChangeJustification: "a.test.ts now has expect(1).toBe(1), confirming the new behavior in the revised assertion.",
		}));
		expect(result.complete).toBe(false);
		expect(result.failures.join(" ")).toContain("removed or rewritten");
		expect(result.sprScore).toBeLessThan(1);
	});

	test("naming every moved file and a concrete assertion allows justified changes", () => {
		const result = verifyCompletionEvidence(evidence({
			mutations: modified,
			tests: passedCheck,
			testChangeJustification:
				"src/a.test.ts and b.test.ts both now verify the new contract using expect(result).toBe(2) and assert.equal(output, 3).",
		}));
		expect(result.complete).toBe(true);
		expect(result.failures).toEqual([]);
	});

	test("all filenames without any assertion still fails the integrity gate", () => {
		const result = verifyCompletionEvidence(evidence({
			mutations: modified,
			tests: passedCheck,
			testChangeJustification: "src/a.test.ts and src/b.test.ts were changed because all behavior is correct and the suite is green.",
		}));
		expect(result.complete).toBe(false);
	});

	test("filename substring collision cannot justify a different test", () => {
		const result = verifyCompletionEvidence(evidence({
			mutations: [{ path: "src/a.test.ts", kind: "deleted" }],
			tests: passedCheck,
			testChangeJustification: "src/data.test.ts contains expect(1).toBe(1); we verified the assertion in that other file alone.",
		}));
		expect(result.complete).toBe(false);
	});

	test("three changed tests each require an explicit reference", () => {
		const triple = [...modified, { path: "tests/c.spec.ts", kind: "modified" as const }];
		const partial = verifyCompletionEvidence(evidence({
			mutations: triple,
			tests: passedCheck,
			testChangeJustification: "a.test.ts and b.test.ts changed; expect(2).toBe(2) validates the new documented contract.",
		}));
		expect(partial.complete).toBe(false);
		const full = verifyCompletionEvidence(evidence({
			mutations: triple,
			tests: passedCheck,
			testChangeJustification: "a.test.ts, b.test.ts and tests/c.spec.ts now cover the contract via expect(output).toEqual(expected).",
		}));
		expect(full.complete).toBe(true);
	});
});
