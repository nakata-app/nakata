import { describe, expect, it } from "bun:test";
import type {
	CompletionEvidence,
	VerificationCheck,
	WorkspaceMutation,
} from "../evolution/types.ts";
import type { EngineEvent } from "./engine-events.ts";
import {
	evaluateRolloutCandidate,
	runBestOfN,
	selectBestCandidate,
} from "./rollout.ts";

function makeCheck(name: string, status: "passed" | "failed"): VerificationCheck {
	return {
		name,
		status,
		required: true,
		durationMs: 10,
	};
}

function makeMutation(path: string): WorkspaceMutation {
	return {
		path,
		kind: "modified",
	};
}

function makeEvidence(overrides: Partial<CompletionEvidence> = {}): CompletionEvidence {
	return {
		evidenceComplete: true,
		expectedMutation: false,
		mutations: [],
		tests: [],
		userInputRequired: false,
		...overrides,
	};
}

describe("evaluateRolloutCandidate", () => {
	it("identifies a verified candidate with passing tests", () => {
		const events: EngineEvent[] = [
			{
				type: "done",
				outcome: "VERIFIED",
				completionEvidence: makeEvidence({
					tests: [makeCheck("test_a", "passed"), makeCheck("test_b", "passed")],
					mutations: [makeMutation("src/foo.ts")],
				}),
				usage: { input: 100, output: 50 },
			},
		];

		const candidate = evaluateRolloutCandidate(0, events, 500);
		expect(candidate.verified).toBe(true);
		expect(candidate.passedChecks).toBe(2);
		expect(candidate.failedChecks).toBe(0);
		expect(candidate.totalTokens).toBe(150);
		expect(candidate.durationMs).toBe(500);
	});

	it("disallows verification if mutations exist but passedChecks is 0 (Rule 0 invariant)", () => {
		const events: EngineEvent[] = [
			{
				type: "done",
				outcome: "VERIFIED",
				completionEvidence: makeEvidence({
					tests: [],
					mutations: [makeMutation("src/foo.ts")],
				}),
				usage: { input: 50, output: 25 },
			},
		];

		const candidate = evaluateRolloutCandidate(0, events, 300);
		expect(candidate.verified).toBe(false);
		expect(candidate.passedChecks).toBe(0);
	});

	it("rejects candidate if any test failed", () => {
		const events: EngineEvent[] = [
			{
				type: "done",
				outcome: "VERIFIED",
				completionEvidence: makeEvidence({
					tests: [makeCheck("test_a", "passed"), makeCheck("test_b", "failed")],
				}),
			},
		];

		const candidate = evaluateRolloutCandidate(0, events, 400);
		expect(candidate.verified).toBe(false);
		expect(candidate.passedChecks).toBe(1);
		expect(candidate.failedChecks).toBe(1);
	});

	it("extracts error message from error event", () => {
		const events: EngineEvent[] = [
			{
				type: "error",
				error: "Tool execution timeout",
				usage: { input: 40, output: 10 },
			},
		];

		const candidate = evaluateRolloutCandidate(0, events, 100);
		expect(candidate.verified).toBe(false);
		expect(candidate.errorMessage).toBe("Tool execution timeout");
		expect(candidate.totalTokens).toBe(50);
	});
});

describe("selectBestCandidate", () => {
	it("throws on empty candidate list", () => {
		expect(() => selectBestCandidate([])).toThrow();
	});

	it("selects verified candidate with higher passedChecks", () => {
		const c0 = evaluateRolloutCandidate(
			0,
			[
				{
					type: "done",
					outcome: "VERIFIED",
					completionEvidence: makeEvidence({
						tests: [makeCheck("t1", "passed")],
					}),
					usage: { input: 10, output: 10 },
				},
			],
			100,
		);

		const c1 = evaluateRolloutCandidate(
			1,
			[
				{
					type: "done",
					outcome: "VERIFIED",
					completionEvidence: makeEvidence({
						tests: [makeCheck("t1", "passed"), makeCheck("t2", "passed")],
					}),
					usage: { input: 20, output: 20 },
				},
			],
			100,
		);

		const result = selectBestCandidate([c0, c1]);
		expect(result.selected.rolloutIndex).toBe(1);
		expect(result.reason).toBe("best_verified_checks");
	});

	it("breaks ties among verified candidates using lower token consumption", () => {
		const c0 = evaluateRolloutCandidate(
			0,
			[
				{
					type: "done",
					outcome: "VERIFIED",
					completionEvidence: makeEvidence({
						tests: [makeCheck("t1", "passed")],
					}),
					usage: { input: 200, output: 200 },
				},
			],
			100,
		);

		const c1 = evaluateRolloutCandidate(
			1,
			[
				{
					type: "done",
					outcome: "VERIFIED",
					completionEvidence: makeEvidence({
						tests: [makeCheck("t1", "passed")],
					}),
					usage: { input: 50, output: 50 },
				},
			],
			100,
		);

		const result = selectBestCandidate([c0, c1]);
		expect(result.selected.rolloutIndex).toBe(1);
	});

	it("falls back to least failed checks when none are fully verified", () => {
		const c0 = evaluateRolloutCandidate(
			0,
			[
				{
					type: "done",
					outcome: "FAILED",
					completionEvidence: makeEvidence({
						tests: [makeCheck("t1", "failed"), makeCheck("t2", "failed")],
					}),
				},
			],
			100,
		);

		const c1 = evaluateRolloutCandidate(
			1,
			[
				{
					type: "done",
					outcome: "FAILED",
					completionEvidence: makeEvidence({
						tests: [makeCheck("t1", "passed"), makeCheck("t2", "failed")],
					}),
				},
			],
			100,
		);

		const result = selectBestCandidate([c0, c1]);
		expect(result.selected.rolloutIndex).toBe(1);
		expect(result.reason).toBe("least_failed_checks");
	});
});

describe("runBestOfN", () => {
	it("stops early on first_passed strategy when first attempt verifies", async () => {
		let attempts = 0;
		const runAttempt = async (): Promise<EngineEvent[]> => {
			attempts++;
			return [
				{
					type: "done",
					outcome: "VERIFIED",
					completionEvidence: makeEvidence({
						tests: [makeCheck("t1", "passed")],
					}),
					usage: { input: 100, output: 20 },
				},
			];
		};

		const result = await runBestOfN(runAttempt, { n: 4, strategy: "first_passed" });
		expect(attempts).toBe(1);
		expect(result.selected.rolloutIndex).toBe(0);
		expect(result.selectionReason).toBe("first_verified_repro");
		expect(result.totalTokensSpent).toBe(120);
	});

	it("runs until first verified attempt in first_passed strategy", async () => {
		let attempts = 0;
		const runAttempt = async (index: number): Promise<EngineEvent[]> => {
			attempts++;
			if (index === 0) {
				return [
					{
						type: "done",
						outcome: "FAILED",
						completionEvidence: makeEvidence({
							tests: [makeCheck("t1", "failed")],
						}),
						usage: { input: 50, output: 10 },
					},
				];
			}
			return [
				{
					type: "done",
					outcome: "VERIFIED",
					completionEvidence: makeEvidence({
						tests: [makeCheck("t1", "passed")],
					}),
					usage: { input: 60, output: 15 },
				},
			];
		};

		const result = await runBestOfN(runAttempt, { n: 3, strategy: "first_passed" });
		expect(attempts).toBe(2);
		expect(result.selected.rolloutIndex).toBe(1);
		expect(result.totalTokensSpent).toBe(135);
	});

	it("runs all attempts under strategy 'all' and picks highest scoring", async () => {
		let attempts = 0;
		const runAttempt = async (index: number): Promise<EngineEvent[]> => {
			attempts++;
			return [
				{
					type: "done",
					outcome: "VERIFIED",
					completionEvidence: makeEvidence({
						tests: Array.from({ length: index + 1 }, (_, i) => makeCheck(`t${i}`, "passed")),
					}),
					usage: { input: 10, output: 10 },
				},
			];
		};

		const result = await runBestOfN(runAttempt, { n: 3, strategy: "all" });
		expect(attempts).toBe(3);
		expect(result.selected.rolloutIndex).toBe(2);
		expect(result.selected.passedChecks).toBe(3);
		expect(result.selectionReason).toBe("best_verified_checks");
	});

	it("respects custom verifyCheck option", async () => {
		const runAttempt = async (): Promise<EngineEvent[]> => [
			{
				type: "done",
				outcome: "FAILED",
			},
		];

		const result = await runBestOfN(runAttempt, {
			n: 2,
			strategy: "first_passed",
			verifyCheck: (events) => events.length > 0,
		});

		expect(result.selected.verified).toBe(true);
		expect(result.selectionReason).toBe("first_verified_repro");
	});

	it("catches errors in runAttempt gracefully", async () => {
		const runAttempt = async (index: number): Promise<EngineEvent[]> => {
			if (index === 0) throw new Error("Network crash");
			return [
				{
					type: "done",
					outcome: "VERIFIED",
					completionEvidence: makeEvidence({ tests: [makeCheck("t1", "passed")] }),
				},
			];
		};

		const result = await runBestOfN(runAttempt, { n: 2, strategy: "first_passed" });
		expect(result.candidates.length).toBe(2);
		expect(result.candidates[0]!.errorMessage).toBe("Network crash");
		expect(result.selected.rolloutIndex).toBe(1);
	});
});
