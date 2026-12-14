// controller.ts — the ONE authority for autonomous cross-turn continuation.
//
// Agent -1 audit findings this module resolves:
//   • P1c: the turn boundary was an if/else race —
//         `if (activeGoal && !goalPaused) runGoalCheck(); else continueLoopAfterTurn();`
//     so /goal silently suppressed /loop and its own iteration/DONE safety
//     checks. There was no single owner of "what happens after an autonomous
//     turn." This module IS that owner: decideContinuation() is a pure function
//     that inspects all continuation state and returns exactly one decision.
//   • P1b: entering the `autoMode` PERMISSION mode also armed autonomous
//     execution. Continuation is a SEPARATE axis here — it consumes its own
//     `autonomousArmed`/loop/goal state, never a permission mode.
//   • P2b: the autonomous loop's stop condition was a magic `DONE` line in a
//     markdown file. Here the DONE sentinel is ONE input signal folded into a
//     structured CompletionState; the control loop's correctness no longer
//     depends on the model remembering an exact string.
//   • §7: /goal, /loop and autonomous continuation keep their distinct policy
//     semantics; this controller COORDINATES them deterministically with an
//     explicit, tested precedence instead of letting them bypass one another.
//
// MECHANISM vs POLICY: this file is POLICY only (should another turn run? which
// prompt? stop and why?). It performs NO side effects — no submit(), no timers,
// no file writes. The TUI (mechanism) calls decideContinuation() and enacts the
// returned decision. That keeps the decision fully unit-testable.

/** Structured completion state — replaces the DONE-string as the authority. */
export type CompletionState =
	| "running" // work in progress; another turn may run
	| "completed" // goal/loop reports done (verified or sentinel)
	| "blocked" // cannot proceed without external input/resource
	| "waiting_for_user" // deliberately yielding to the user
	| "failed"; // terminal failure

/** The single decision the controller returns for a completed autonomous turn. */
export type ContinuationDecision =
	| { kind: "continue"; reason: string; prompt: string; via: ContinuationOwner }
	| { kind: "runGoalCheck"; reason: string }
	| { kind: "stop"; reason: string; completion: CompletionState }
	| { kind: "waitForUser"; reason: string }
	| { kind: "blocked"; reason: string };

/** Which policy produced a `continue`/decision (for display + tests). */
export type ContinuationOwner = "goal" | "autonomous" | "loop";

/** Live /goal policy state (mirrors ActiveGoal, minus TUI wiring). */
export interface GoalPolicyState {
	active: boolean;
	paused: boolean;
}

/** Live /loop + autonomous policy state. */
export interface LoopPolicyState {
	active: boolean;
	/** true for the goal-locked autonomous loop, false for a plain /loop. */
	autonomous: boolean;
	iterations: number;
	/** Safety cap; reaching it stops the loop. */
	maxIterations: number;
	/** Interval loops re-fire on a timer, not at the turn boundary. */
	intervalMs: number | null;
	/** Checkpoint loops run a notes→compact phase machine. */
	checkpoint: boolean;
	phase: "main" | "notes" | "compacting";
	/** The prompt to re-submit for a when-idle / autonomous continue. */
	prompt: string;
}

/** All inputs the turn-boundary decision consumes. */
export interface ContinuationInputs {
	/** A turn is still executing; never decide mid-turn. */
	busy: boolean;
	/** Queued user messages were drained this turn end (they take priority). */
	hasQueuedWork: boolean;
	goal: GoalPolicyState | null;
	loop: LoopPolicyState | null;
	/**
	 * Structured completion signal for the autonomous loop, derived from all
	 * available evidence (DONE sentinel, lifecycle goalSatisfied, explicit stop).
	 * `null` means "no terminal signal observed → still running."
	 */
	autonomousCompletion: CompletionState | null;
}

/**
 * decideContinuation — the authoritative turn-boundary policy.
 *
 * PRECEDENCE (explicit, deterministic, tested — never an implicit if/else winner):
 *   0. busy                    → stop (never act mid-turn)
 *   1. queued user work        → waitForUser (queue drains first; user > autonomy)
 *   2. active /goal (unpaused) → runGoalCheck (the judge owns goal continuation)
 *   3. autonomous loop         → completion signal decides continue vs stop,
 *                                bounded by the iteration cap
 *   4. plain /loop (when-idle) → continue with the loop prompt
 *   5. interval /loop          → stop here (its own timer re-fires it)
 *   6. nothing active          → waitForUser
 *
 * A /goal and a /loop may BOTH be set; precedence resolves them deterministically
 * (goal check runs; the loop does not also fire the same turn), and BOTH keep
 * their own policy semantics — the controller never lets one silently disable the
 * other's safety checks the way the old if/else did.
 */
export function decideContinuation(
	input: ContinuationInputs,
): ContinuationDecision {
	if (input.busy) {
		return { kind: "stop", reason: "a turn is still running", completion: "running" };
	}

	// User-supplied work always takes precedence over autonomous continuation.
	if (input.hasQueuedWork) {
		return { kind: "waitForUser", reason: "queued user messages drain first" };
	}

	// /goal owns goal-directed continuation via its judge.
	if (input.goal?.active && !input.goal.paused) {
		return { kind: "runGoalCheck", reason: "active goal: judge verifies the stop condition" };
	}

	const loop = input.loop;
	if (!loop || !loop.active) {
		return { kind: "waitForUser", reason: "no active goal or loop" };
	}

	// Autonomous goal-locked loop: structured completion + iteration cap.
	if (loop.autonomous) {
		if (input.autonomousCompletion === "completed") {
			return { kind: "stop", reason: "autonomous goal completed", completion: "completed" };
		}
		if (input.autonomousCompletion === "failed") {
			return { kind: "stop", reason: "autonomous run failed", completion: "failed" };
		}
		if (input.autonomousCompletion === "blocked") {
			return { kind: "blocked", reason: "autonomous run is blocked; needs input" };
		}
		if (input.autonomousCompletion === "waiting_for_user") {
			return { kind: "waitForUser", reason: "autonomous run is waiting for the user" };
		}
		if (loop.iterations >= loop.maxIterations) {
			return {
				kind: "stop",
				reason: `safety limit (${loop.maxIterations} iterations) reached`,
				completion: "failed",
			};
		}
		return {
			kind: "continue",
			reason: "autonomous goal not yet complete",
			prompt: loop.prompt,
			via: "autonomous",
		};
	}

	// Interval /loop re-fires on its own timer — do not also continue here.
	if (loop.intervalMs !== null) {
		return { kind: "stop", reason: "interval loop re-fires on its timer", completion: "running" };
	}

	// When-idle /loop (and checkpoint loops) continue at the turn boundary.
	return {
		kind: "continue",
		reason: loop.checkpoint ? "checkpoint loop: next phase" : "when-idle loop: re-run",
		prompt: loop.prompt,
		via: "loop",
	};
}

/**
 * Fold all available completion evidence into ONE structured CompletionState.
 * The DONE sentinel is just one signal here, not the sole authority (P2b).
 *
 * Precedence of evidence: an explicit terminal signal (failed/blocked/waiting)
 * from the runtime beats the DONE sentinel; the sentinel and lifecycle
 * goalSatisfied both mean "completed"; otherwise the loop is still running.
 */
export function deriveCompletionState(evidence: {
	/** The model wrote the DONE line to the checkpoint file. */
	doneSentinel?: boolean;
	/** The lifecycle reconciler reported the goal satisfied (advisory). */
	lifecycleGoalSatisfied?: boolean;
	/** An explicit runtime terminal signal, if any. */
	explicit?: CompletionState;
}): CompletionState {
	if (
		evidence.explicit === "failed" ||
		evidence.explicit === "blocked" ||
		evidence.explicit === "waiting_for_user"
	) {
		return evidence.explicit;
	}
	if (evidence.explicit === "completed") return "completed";
	if (evidence.doneSentinel === true) return "completed";
	if (evidence.lifecycleGoalSatisfied === true) return "completed";
	return "running";
}

/** The authoritative Act facts the continuation policy reads (M4). A subset of
 *  the durable Act snapshot — status + diagnostic outcome. The controller READS
 *  these; it never manufactures them. */
export interface ActCompletionView {
	status: "running" | "suspended" | "verified" | "failed" | "cancelled";
	outcome: "VERIFIED" | "FAILED" | "INCONCLUSIVE" | null;
}

/**
 * M4: map the AUTHORITATIVE durable Act state/outcome to the CompletionState the
 * turn-boundary policy consumes. Act is execution truth; this is the read.
 *
 * CRUCIAL (M3-audit rule): FAILED and INCONCLUSIVE both use Act.status `failed`,
 * but they are NOT the same to continuation policy — this function inspects
 * `outcome` to keep them distinct:
 *   - verified / outcome VERIFIED  → "completed"  (stop this unit of work)
 *   - failed  + outcome FAILED     → "failed"     (genuine failure policy)
 *   - failed  + outcome INCONCLUSIVE → "running"  (NOT a failure; the autonomous
 *       loop should take another BOUNDED turn — bounded by maxIterations — rather
 *       than terminate. Inconclusive ≠ done and ≠ failed.)
 *   - running / suspended          → "running"    (never pretend success)
 *   - cancelled                    → "failed"     (deliberately stopped; do not
 *       continue, and it is not a success)
 */
export function completionFromAct(act: ActCompletionView): CompletionState {
	if (act.status === "verified" || act.outcome === "VERIFIED") return "completed";
	if (act.status === "cancelled") return "failed";
	if (act.status === "failed") {
		// Distinguish genuine failure from inconclusive (M3-audit invariant).
		return act.outcome === "INCONCLUSIVE" ? "running" : "failed";
	}
	// running / suspended: work is not complete; never a success.
	return "running";
}

/**
 * M4 resolver: prefer AUTHORITATIVE Act state when an Act exists for this unit of
 * work; otherwise fall back to the legacy hint-based deriveCompletionState for
 * histories that genuinely predate Act. Act wins over the DONE sentinel and
 * model prose whenever an Act is present — the sentinel can never contradict a
 * running or verified Act.
 *
 * `act === null` is the explicit LEGACY fallback: it means "no Act for this
 * execution" (an old session), NOT failure and NOT success. In that case the old
 * doneSentinel/lifecycle hints decide, exactly as before Act existed.
 */
export function resolveAutonomousCompletion(
	act: ActCompletionView | null,
	legacyHints: {
		doneSentinel?: boolean;
		lifecycleGoalSatisfied?: boolean;
		explicit?: CompletionState;
	},
	/**
	 * LANDING-GATE authority marker. When true, THIS execution entered the
	 * Act-aware path (an Act was expected). If the Act is then unavailable
	 * (`act === null` because open/read/close persistence failed), the run MUST
	 * NOT silently downgrade to legacy DONE/lifecycle completion authority — it
	 * FAILS CLOSED to "blocked" (an infrastructure failure the controller yields
	 * as a blocked decision), never a fabricated "completed". The legacy hint path
	 * is reserved for genuine no-Act executions (actEnabled === false), i.e. old
	 * sessions that predate Act.
	 */
	actEnabled = false,
): CompletionState {
	if (act !== null) return completionFromAct(act);
	// Act expected but unavailable → fail closed. Never legacy fallback here.
	if (actEnabled) return "blocked";
	return deriveCompletionState(legacyHints);
}
