import type { CompletionGate } from "../evolution/types.ts";
import type { AttemptResult } from "../act/execution.ts";

/**
 * V1.1: classify a completion-gate decision into an AttemptResult for the
 * durable Execution lifecycle authority. The gate stays the COMPLETION-evidence
 * authority; this only TRANSLATES its decision (plus the retry-budget fact) into
 * the lifecycle vocabulary advanceExecution understands. It invents no new
 * semantic completion judgment.
 *
 *   gate retry (budget left)        -> no_transition  (Execution keeps running)
 *   gate retry (budget exhausted)   -> guard_exhausted (non-success terminal)
 *   gate complete VERIFIED          -> verified_completion (+ derived evidence)
 *   gate complete BLOCKED           -> waiting (user input required -> suspend)
 *   gate complete FAILED            -> failed
 *   gate complete INCONCLUSIVE      -> failed (non-success terminal at lifecycle)
 */
export function classifyAttemptResult(
	decision: Awaited<ReturnType<CompletionGate["evaluate"]>>,
	baseVersion: number,
	budgetExhausted: boolean,
): AttemptResult {
	if (decision.action === "retry") {
		return {
			kind: budgetExhausted ? "guard_exhausted" : "no_transition",
			baseVersion,
			detail: decision.evidence,
		};
	}
	// decision.action === "complete"
	switch (decision.outcome) {
		case "VERIFIED": {
			const ce = decision.completionEvidence;
			// Honest evidence refs derived from the gate's real CompletionEvidence.
			const evidence: string[] = [];
			const mut = ce?.mutations?.length ?? 0;
			if (mut > 0) evidence.push(`mutations: ${mut}`);
			const passed = (ce?.tests ?? []).filter((t) => t.status === "passed").length;
			if (passed > 0) evidence.push(`checks-passed: ${passed}`);
			if (evidence.length === 0) {
				// Conversational / nothing to prove: a truthful classification, not a
				// fabricated proof (matches the M3 mirror's honesty rule).
				evidence.push("conversational-turn: no work claimed, nothing to verify");
			}
			return { kind: "verified_completion", baseVersion, evidence };
		}
		case "BLOCKED":
			return { kind: "waiting", baseVersion, detail: decision.evidence };
		default:
			// FAILED / INCONCLUSIVE -> non-success terminal at the lifecycle level.
			return { kind: "failed", baseVersion, detail: decision.evidence };
	}
}

