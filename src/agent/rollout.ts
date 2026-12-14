// B5: Gated Best-of-N with Execution-Based Selection (arXiv 2506.19290 Skywork-SWE).
//
// Key Principle (Rule 0 Zero-Reward-Hacking):
// Selection is strictly EXECUTION-GROUNDED: candidates are chosen based on whether
// verification tests/checks passed, never by subjective LLM-judge prose.

import type { EngineEvent } from "./engine-events.ts";

export interface RolloutCandidate {
	rolloutIndex: number;
	events: EngineEvent[];
	outcome?: string;
	passedChecks: number;
	failedChecks: number;
	verified: boolean;
	totalTokens: number;
	durationMs: number;
	errorMessage?: string;
}

export interface BestOfNOptions {
	/** Number of candidate rollouts (N). Default: 2, bounded in [1, 8]. */
	n?: number;
	/**
	 * Execution strategy:
	 * - "first_passed": Runs rollouts and returns immediately upon the first verified pass (token-conserving).
	 * - "all": Runs all N rollouts and selects the highest-scoring verified candidate.
	 * Default: "first_passed".
	 */
	strategy?: "first_passed" | "all";
	/** Custom check to evaluate candidate events. If omitted, evaluates completionEvidence tests. */
	verifyCheck?: (events: EngineEvent[]) => Promise<boolean> | boolean;
	signal?: AbortSignal;
}

export interface BestOfNResult {
	selected: RolloutCandidate;
	candidates: RolloutCandidate[];
	totalTokensSpent: number;
	selectionReason: "first_verified_repro" | "best_verified_checks" | "least_failed_checks" | "first_completed";
}

/**
 * Extracts execution-grounded metrics from a rollout's engine events.
 */
export function evaluateRolloutCandidate(
	rolloutIndex: number,
	events: EngineEvent[],
	durationMs: number,
): RolloutCandidate {
	const doneEvent = events.findLast((e) => e.type === "done");
	const errorEvent = events.find((e) => e.type === "error");
	const evidence = doneEvent?.type === "done" ? doneEvent.completionEvidence : undefined;

	let passedChecks = 0;
	let failedChecks = 0;
	if (evidence?.tests) {
		for (const test of evidence.tests) {
			if (test.status === "passed") passedChecks++;
			else if (test.status === "failed") failedChecks++;
		}
	}

	let totalTokens = 0;
	if (doneEvent?.type === "done" && doneEvent.usage) {
		totalTokens = (doneEvent.usage.input ?? 0) + (doneEvent.usage.output ?? 0);
	} else if (errorEvent?.type === "error" && errorEvent.usage) {
		totalTokens = (errorEvent.usage.input ?? 0) + (errorEvent.usage.output ?? 0);
	}

	const outcome = doneEvent?.type === "done" ? doneEvent.outcome : undefined;
	const isVerified =
		outcome === "VERIFIED" &&
		evidence?.evidenceComplete !== false &&
		failedChecks === 0 &&
		(passedChecks > 0 || (evidence?.mutations?.length ?? 0) === 0);

	return {
		rolloutIndex,
		events,
		outcome,
		passedChecks,
		failedChecks,
		verified: isVerified,
		totalTokens,
		durationMs,
		errorMessage: errorEvent?.type === "error" ? errorEvent.error : undefined,
	};
}

/**
 * Pure selection function: picks the best candidate among rollouts strictly by execution evidence.
 */
export function selectBestCandidate(
	candidates: RolloutCandidate[],
): { selected: RolloutCandidate; reason: BestOfNResult["selectionReason"] } {
	if (candidates.length === 0) {
		throw new Error("Cannot select best candidate from an empty list");
	}

	// 1. Verified candidates with passing checks and 0 failures
	const verified = candidates.filter((c) => c.verified);
	if (verified.length > 0) {
		// Prefer candidate with most passed checks; break ties with lower token consumption
		const best = verified.reduce((a, b) => {
			if (b.passedChecks > a.passedChecks) return b;
			if (b.passedChecks === a.passedChecks && b.totalTokens < a.totalTokens) return b;
			return a;
		});
		return { selected: best, reason: "best_verified_checks" };
	}

	// 2. Completed candidates with fewest test failures
	const completed = candidates.filter((c) => c.outcome !== undefined && !c.errorMessage);
	if (completed.length > 0) {
		const best = completed.reduce((a, b) => {
			if (b.failedChecks < a.failedChecks) return b;
			if (b.failedChecks === a.failedChecks && b.passedChecks > a.passedChecks) return b;
			return a;
		});
		return { selected: best, reason: "least_failed_checks" };
	}

	// 3. Fallback to first candidate
	return { selected: candidates[0]!, reason: "first_completed" };
}

/**
 * Executes Best-of-N rollouts across independent task attempts and selects
 * the winning candidate using execution-grounded checks (Skywork-SWE B5).
 */
export async function runBestOfN(
	runAttempt: (index: number, signal?: AbortSignal) => Promise<EngineEvent[]>,
	options: BestOfNOptions = {},
): Promise<BestOfNResult> {
	const n = Math.min(8, Math.max(1, options.n ?? 2));
	const strategy = options.strategy ?? "first_passed";
	const candidates: RolloutCandidate[] = [];
	let totalTokensSpent = 0;

	for (let i = 0; i < n; i++) {
		options.signal?.throwIfAborted();
		const startTime = Date.now();
		let events: EngineEvent[];
		try {
			events = await runAttempt(i, options.signal);
		} catch (error) {
			events = [{ type: "error", error: error instanceof Error ? error.message : String(error) }];
		}
		const durationMs = Date.now() - startTime;
		const candidate = evaluateRolloutCandidate(i, events, durationMs);

		// If a custom verifyCheck was provided, evaluate it
		if (options.verifyCheck) {
			try {
				const checkPassed = await options.verifyCheck(events);
				candidate.verified = checkPassed;
				if (checkPassed) candidate.passedChecks = Math.max(1, candidate.passedChecks);
			} catch {
				candidate.verified = false;
			}
		}

		candidates.push(candidate);
		totalTokensSpent += candidate.totalTokens;

		// Early-exit optimization for "first_passed": if this rollout verified, return immediately
		if (strategy === "first_passed" && candidate.verified) {
			return {
				selected: candidate,
				candidates,
				totalTokensSpent,
				selectionReason: "first_verified_repro",
			};
		}
	}

	const { selected, reason } = selectBestCandidate(candidates);
	return {
		selected,
		candidates,
		totalTokensSpent,
		selectionReason: reason,
	};
}
