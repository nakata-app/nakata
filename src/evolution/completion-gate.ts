import type {
	CompletionEvidence,
	CompletionGate,
	CompletionGateContext,
	CompletionGateDecision,
} from "./types.ts";
import { verifyCompletionEvidence } from "./evidence-verifier.ts";

/** True when the turn was purely conversational (no claims, no expected
 *  mutation, no tests that actually ran). The completion gate has nothing to
 *  verify for such turns, so they must not produce an INCONCLUSIVE receipt. */
export function isConversationalEvidence(evidence: CompletionEvidence): boolean {
	// A turn that claimed completion ("done, I fixed it") but produced no work is
	// NOT conversational — it is the half-finish case. Never wave it through.
	if (evidence.claimedCompletionWithoutWork) return false;
	// A turn that ANNOUNCED continuation ("now I'll run the tests") is not a final
	// conversational answer either — the loop must keep going, not finalize.
	if (evidence.continuationIntent) return false;
	// A turn that actually ATTEMPTED a tool is work, not small talk. Keep this
	// separate from successful toolCallCount: a failed/denied Read still means
	// the agent attempted work and must not be waved through as conversation.
	// Older evidence objects predate attemptedToolCallCount, so fall back to the
	// legacy counter for backward compatibility.
	if ((evidence.attemptedToolCallCount ?? evidence.toolCallCount ?? 0) > 0) return false;
	// Only a genuinely speech-only turn (no tools at all) with an expected
	// mutation is conversational. Pure chat ("hello", small talk) has nothing to
	// verify, so it finalizes as VERIFIED instead of looping as INCONCLUSIVE.
	return (
		!evidence.sawMutatingTool &&
		!evidence.expectedMutation &&
		evidence.mutations.length === 0 &&
		evidence.tests.every((t) => t.status === "not_applicable")
	);
}

function correctionEvidence(reasons: string[]): string {
	return [
		"Completion gate rejected the attempted completion.",
		"Use the following evidence, correct the work, and verify again:",
		...reasons.map((reason) => `- ${reason}`),
	].join("\n");
}

export function evaluateCompletion(
	evidence: CompletionEvidence,
	attempt: number,
	maxCorrectiveRetries: number,
): CompletionGateDecision {
	if (evidence.userInputRequired) {
		return {
			action: "complete",
			outcome: "BLOCKED",
			evidence:
				"Completion is blocked because explicit user input is required.",
			completionEvidence: evidence,
		};
	}

	// Continuation-intent guard (progress ≠ final). The model announced more
	// work ("now I'll run the tests", "devam ediyorum") but the turn ended with
	// no tool call. A progress update must NEVER finalize a turn: while the task
	// is not hard-blocked, send the loop back to actually continue instead of
	// emitting a (false) Done/INCONCLUSIVE receipt. This enforces the invariant
	// `if (!taskComplete && !hardBlocked) cannotFinalize` at runtime rather than
	// trusting the model's natural-language promise to continue. Bounded by the
	// same corrective-retry budget so it cannot loop forever.
	if (evidence.continuationIntent) {
		const message = [
			"You stated you would continue working (a progress update), but the turn",
			"ended without calling any tool and the task is not verifiably complete.",
			"A progress update never ends the turn. Continue executing NOW: call the",
			"next tool to do the work you described, then verify. Only stop when the",
			"task is actually complete, you need required user input, or you are",
			"hard-blocked.",
		].join(" ");
		if (attempt < maxCorrectiveRetries)
			return { action: "retry", evidence: message };
		// Retry budget exhausted: this is a stuck non-progress state, not a
		// success. Surface it as BLOCKED (verification unavailable), never Done.
		return {
			action: "complete",
			outcome: "BLOCKED",
			evidence:
				"Repeatedly announced continuation without performing the work; " +
				"stopping to avoid a loop. The task was not completed.",
			completionEvidence: evidence,
		};
	}

	// The verifier owns evidence facts; this gate owns only retry/terminal policy.
	// Keeping the two separate prevents a future verifier from silently becoming
	// a termination mechanism.
	const verification = verifyCompletionEvidence(evidence);
	const failures = verification.failures;

	if (failures.length > 0) {
		const message = correctionEvidence(failures);
		if (attempt < maxCorrectiveRetries)
			return { action: "retry", evidence: message };
		return {
			action: "complete",
			outcome: "FAILED",
			evidence: message,
			completionEvidence: evidence,
		};
	}

	// Only a genuinely inconclusive check blocks completion; the observer's
	// not_applicable fallback (no test command ran this turn) must NOT make the
	// gate unreachable, otherwise every non-test turn is INCONCLUSIVE forever.
	const unavailable = verification.unavailable;
	// Pure conversational turns (no claims, no expected mutation, no tests)
	// should not produce an INCONCLUSIVE receipt. The gate is only meaningful
	// when the agent actually attempted work.
	if (isConversationalEvidence(evidence)) {
		return {
			action: "complete",
			outcome: "VERIFIED",
			evidence: "",
			completionEvidence: evidence,
		};
	}

	// A successful, non-mutating tool result is sufficient evidence for a
	// read-only factual turn. This branch is deliberately narrow: it requires
	// explicit authoritative tool evidence, while mutation claims still use the
	// strict checks below and unsupported claims with no matching evidence remain
	// inconclusive.
	if (
		evidence.authoritativeToolEvidence !== undefined &&
		evidence.authoritativeToolEvidence.length > 0 &&
		!evidence.expectedMutation &&
		evidence.mutations.length === 0 &&
		!unavailable
	) {
		return {
			action: "complete",
			outcome: "VERIFIED",
			evidence: "Read-only completion supported by authoritative tool evidence.",
			completionEvidence: evidence,
		};
	}

	// Tool activity without any successful result is neither conversation nor
	// verification. A denied/failed read-only call used to fall through to the
	// default VERIFIED arm because there was no mutation/check failure to name.
	// Require independent positive evidence before such an attempt can verify.
	const attemptedToolCalls = verification.attemptedToolCalls;
	const successfulToolCalls = verification.successfulToolCalls;
	const hasPassedCheck = verification.passedChecks > 0;
	if (
		attemptedToolCalls > 0 &&
		successfulToolCalls === 0 &&
		evidence.mutations.length === 0 &&
		!hasPassedCheck
	) {
		return {
			action: "complete",
			outcome: "INCONCLUSIVE",
			evidence: "Tool work was attempted, but no successful tool result or independent verification evidence was produced.",
			completionEvidence: evidence,
		};
	}

	if (!evidence.evidenceComplete || unavailable) {
		return {
			action: "complete",
			outcome: "INCONCLUSIVE",
			evidence: !evidence.evidenceComplete
				? "Done, but completion could not be verified (no claim checks or tests ran)."
				: "Done, but verification was inconclusive (checks did not run to completion).",
			completionEvidence: evidence,
		};
	}

	return {
		action: "complete",
		outcome: "VERIFIED",
		evidence: "All required completion evidence passed.",
		completionEvidence: evidence,
	};
}

export function createCompletionGate(options: {
	maxCorrectiveRetries?: number;
	collect(context: CompletionGateContext): Promise<CompletionEvidence>;
}): CompletionGate {
	const maxCorrectiveRetries = options.maxCorrectiveRetries ?? 2;
	if (!Number.isInteger(maxCorrectiveRetries) || maxCorrectiveRetries < 0) {
		throw new Error("maxCorrectiveRetries must be a non-negative integer");
	}
	return {
		maxCorrectiveRetries,
		async evaluate(context) {
			const evidence = await options.collect(context);
			return evaluateCompletion(
				{ ...evidence, stopReason: evidence.stopReason ?? context.stopReason },
				context.attempt,
				maxCorrectiveRetries,
			);
		},
	};
}