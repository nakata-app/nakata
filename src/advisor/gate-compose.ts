// Svelka Advisor — completion-gate composition.
//
// runAgent takes a SINGLE completionGate. When both the evolution gate and the
// advisor gate are active, we must run both without a parallel mechanism. This
// composes them into one CompletionGate that is stricter than either alone:
//
//   evaluate order: run the base (evolution) gate first; if IT says retry, honor
//   that (evidence must be verified before the advisor even weighs in). Only when
//   the base gate is satisfied ("complete") do we ask the advisor. The advisor
//   can then still send it back (retry) or approve (complete). This makes the
//   advisor the FINAL word on completion, layered on top of evidence checks.
//
// maxCorrectiveRetries = max of the two, so neither gate's retry budget is
// truncated by the other.

import type {
	CompletionGate,
	CompletionGateContext,
	CompletionGateDecision,
} from "../evolution/types.ts";

/**
 * Compose a base gate (may be undefined) with the advisor gate. Returns the
 * advisor gate alone when there is no base, so the common case is zero overhead.
 */
export function composeCompletionGates(
	base: CompletionGate | undefined,
	advisor: CompletionGate,
): CompletionGate {
	if (!base) return advisor;

	return {
		maxCorrectiveRetries: Math.max(base.maxCorrectiveRetries, advisor.maxCorrectiveRetries),
		async evaluate(ctx: CompletionGateContext): Promise<CompletionGateDecision> {
			const baseDecision = await base.evaluate(ctx);
			// Evidence gate not satisfied → bounce back before advisor spends a review.
			if (baseDecision.action === "retry") return baseDecision;
			// Evidence satisfied → advisor has the final say on completion.
			const advisorDecision = await advisor.evaluate(ctx);
			if (advisorDecision.action === "complete") {
				return {
					...advisorDecision,
					completionEvidence: {
						...baseDecision.completionEvidence,
						...advisorDecision.completionEvidence,
						mutations:
							advisorDecision.completionEvidence.mutations.length > 0
								? advisorDecision.completionEvidence.mutations
								: baseDecision.completionEvidence.mutations,
						tests:
							advisorDecision.completionEvidence.tests.length > 0
								? advisorDecision.completionEvidence.tests
								: baseDecision.completionEvidence.tests,
						repository:
							advisorDecision.completionEvidence.repository ??
							baseDecision.completionEvidence.repository,
						workspace:
							advisorDecision.completionEvidence.workspace ??
							baseDecision.completionEvidence.workspace,
					},
				};
			}
			return advisorDecision;
		},
	};
}
