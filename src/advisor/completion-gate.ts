// Svelka Advisor — production completion gate adapter.
//
// This is the REAL worker integration point. The engine (src/agent/engine.ts)
// already exposes a `completionGate?: CompletionGate` seam that fires when the
// worker's turn ends at a stop boundary ("believes task complete"). We implement
// that SAME interface (src/evolution/types.ts) so the advisor final audit rides
// the canonical completion path — no parallel completion flow.
//
// Verdict → CompletionGateDecision mapping (deterministic):
//   CONTINUE                 → complete   (real completion allowed)
//   REVISE                   → retry      (worker returns to execution/revision)
//   BLOCK                    → retry until maxCorrectiveRetries, then FAILED
//   disabled/skipped/fail-open → complete (existing worker flow byte-for-byte)
//   fail-closed (unavailable)  → retry    (completion denied per failureMode)
//
// When the advisor is disabled the gate is not installed at all (see wiring in
// query integration), so users who never enable it see ZERO behaviour change.

import type {
	CompletionEvidence,
	CompletionGate,
	CompletionGateContext,
	CompletionGateDecision,
} from "../evolution/types.ts";
import type { CheckpointRunner, CompletionGateResult } from "./checkpoint-runner.ts";

/** Minimal, honest evidence object for a "complete" decision from the advisor. */
function advisorEvidence(stopReason?: string): CompletionEvidence {
	return {
		evidenceComplete: true,
		expectedMutation: false,
		mutations: [],
		tests: [],
		userInputRequired: false,
		...(stopReason !== undefined && { stopReason }),
	};
}

export interface AdvisorGateDeps {
	runner: CheckpointRunner;
	/** Goal + task id for the final_audit checkpoint. */
	goal: string;
	taskId: string;
	/** Pulls current evidence for the checkpoint (worker summary/changed files). */
	collectCheckpointFields?: () => {
		workerSummary?: string;
		changedFiles?: string[];
		tests?: { passed?: number; failed?: number; summary?: string };
	};
	/** Cancellation (worker cancel / shutdown). */
	signal?: AbortSignal;
	/** How many times a BLOCK/deny may bounce back to the worker before FAILED. */
	maxCorrectiveRetries?: number;
}

/**
 * Build a CompletionGate backed by the advisor. Install this into runAgent's
 * `completionGate` slot ONLY when advisor.enabled && advisor.reviewCompletion.
 */
export function createAdvisorCompletionGate(deps: AdvisorGateDeps): CompletionGate {
	const maxCorrectiveRetries = deps.maxCorrectiveRetries ?? 2;

	return {
		maxCorrectiveRetries,
		async evaluate(ctx: CompletionGateContext): Promise<CompletionGateDecision> {
			const fields = deps.collectCheckpointFields?.() ?? {};
			const result: CompletionGateResult = await deps.runner.runCompletionGate(
				{
					taskId: deps.taskId,
					goal: deps.goal,
					...(fields.workerSummary !== undefined && { workerSummary: fields.workerSummary }),
					...(fields.changedFiles !== undefined && { changedFiles: fields.changedFiles }),
					...(fields.tests !== undefined && { tests: fields.tests }),
				},
				deps.signal,
			);

			if (result.allowed) {
				return {
					action: "complete",
					outcome: "VERIFIED",
					evidence: result.note,
					completionEvidence: advisorEvidence(ctx.stopReason),
				};
			}

			// Denied. Decide retry vs terminal.
			const verdict = result.outcome?.verdict?.verdict;
			const findings = result.outcome?.verdict?.findings ?? [];
			const findingText = findings.length
				? `\nFindings:\n${findings
						.map((f) => `- [${f.severity}] ${f.title}${f.recommendation ? ` → ${f.recommendation}` : ""}`)
						.join("\n")}`
				: "";
			const nextAction = result.outcome?.verdict?.recommendedNextAction
				? `\nRecommended next action: ${result.outcome.verdict.recommendedNextAction}`
				: "";

			// Out of corrective budget → terminal. BLOCK maps to BLOCKED outcome,
			// everything else (REVISE/fail-closed) to FAILED, mirroring the engine's
			// terminal-on-exhaustion semantics.
			if (ctx.attempt >= maxCorrectiveRetries) {
				return {
					action: "complete",
					outcome: verdict === "BLOCK" ? "BLOCKED" : "FAILED",
					evidence: `Advisor did not approve completion after ${ctx.attempt + 1} attempts. ${result.note}${findingText}`,
					completionEvidence: advisorEvidence(ctx.stopReason),
				};
			}

			// Bounce back to the worker with the advisor's reasoning as evidence.
			return {
				action: "retry",
				evidence: `Advisor ${verdict ?? "denied"} the completion. Do not finish yet.\n${result.note}${findingText}${nextAction}`,
			};
		},
	};
}
