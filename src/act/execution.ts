// act/execution.ts — Engine/Harness Runtime Kernel V1: the Attempt/Execution
// runtime contract and the ONE pure transition authority (advanceExecution).
//
// This module NAMES, in one place, the execution semantics Kernel V0 proved
// implicitly inside the engine loop, and routes them into the durable Act
// lifecycle. It is PURE (no I/O): it decides what SHOULD happen to an Execution
// given the committed Execution state and the result of one Attempt. The caller
// (query/engine) performs the durable commit via ActStore.
//
// It does NOT duplicate the completion gate: the gate decides completion vs
// retry vs blocked from EVIDENCE; this authority TRANSLATES that decision, plus
// guard/cancel/error conditions, into an Execution lifecycle transition. One
// authority, not termination logic scattered across engine/query/TUI/observer.
//
// Vocabulary:
//   EXECUTION = the durable logical user task. Identity = Act.id. Its lifecycle
//               status is the Act status (running/suspended/verified/failed/
//               cancelled). Its version/generation = Act.cursor.
//   ATTEMPT   = one bounded model/provider invocation. Attempt end != Execution
//               end. Every Attempt reasons from a base Execution version.

import type { ActStatus } from "./types.ts";

/** Terminal reason for one bounded Attempt (why the model invocation ended). */
export type AttemptResultKind =
	| "verified_completion" // gate accepted completion (runtime-validated)
	| "tool_progress" // Attempt did real work and the loop should continue
	| "no_transition" // model stopped with no tool + not complete (continue)
	| "waiting" // required user/human/external input (BLOCKED_WAITING)
	| "failed" // definitive runtime failure (gate FAILED / required check failed)
	| "provider_error" // transient/permanent provider failure this Attempt
	| "cancelled" // user cancellation / interrupt
	| "guard_exhausted"; // maxTurns / corrective-retry / doom-loop budget spent

/** The result of one Attempt, as classified by the engine + completion gate. */
export interface AttemptResult {
	kind: AttemptResultKind;
	/** The Execution version (Act.cursor) this Attempt reasoned from. */
	baseVersion: number;
	/** Honest evidence refs backing a verified completion (else empty). */
	evidence?: string[];
	/** Optional human-readable reason (waiting cause, failure detail). */
	detail?: string;
}

/** What the runtime should do to the Execution next. `commit` transitions are
 *  durable Act operations; `continue` keeps the same running Act and schedules
 *  another Attempt. */
export type ExecutionTransition =
	| { op: "continue"; reason: AttemptResultKind } // stay running, next Attempt
	| { op: "close"; status: "verified"; evidence: string[] }
	| { op: "close"; status: "failed"; detail?: string }
	| { op: "suspend"; detail?: string } // BLOCKED_WAITING (durably parked)
	| { op: "cancel"; detail?: string }
	| { op: "stale" }; // Attempt base version is behind committed Execution

/**
 * THE runtime transition authority.
 *
 * Given the committed Execution status + version and one Attempt's result,
 * decide the Execution's next lifecycle transition. Pure and total.
 *
 * Invariants enforced here (the research/Kernel invariants, in code):
 *   - MODEL STOPPED != EXECUTION COMPLETED: no_transition/tool_progress -> continue.
 *   - COMPLETION IS RUNTIME-OWNED: only verified_completion closes verified, and
 *     only with non-empty evidence (else it is treated as still-running).
 *   - CRASH/ERROR != SUCCESS: provider_error never closes verified.
 *   - BUDGET EXHAUSTION != SUCCESS: guard_exhausted never closes verified.
 *   - WAITING != COMPLETED: waiting suspends (nonterminal), never closes.
 *   - STALE WORKER MUST NOT COMMIT: a base version behind the committed version
 *     yields `stale` (caller must not apply it).
 *   - TERMINAL IS TERMINAL: any result against an already-terminal Execution is
 *     a no-op continue-equivalent surfaced as `stale` so the caller ignores it.
 */
export function advanceExecution(
	execution: { status: ActStatus; version: number },
	attempt: AttemptResult,
): ExecutionTransition {
	// A terminal Execution accepts no further transitions. Surface as stale so the
	// caller drops the Attempt result rather than mutating terminal truth.
	if (
		execution.status === "verified" ||
		execution.status === "failed" ||
		execution.status === "cancelled"
	) {
		return { op: "stale" };
	}

	// Stale-worker guard: this Attempt reasoned from an older committed version
	// than the Execution now holds. It must not overwrite newer state.
	if (attempt.baseVersion < execution.version) {
		return { op: "stale" };
	}

	switch (attempt.kind) {
		case "verified_completion": {
			const evidence = attempt.evidence ?? [];
			// COMPLETION IS RUNTIME-OWNED + VERIFIED requires evidence. A "verified"
			// result with no evidence is not a real completion; keep running.
			if (evidence.length === 0) return { op: "continue", reason: "no_transition" };
			return { op: "close", status: "verified", evidence };
		}
		case "tool_progress":
		case "no_transition":
			// Unfinished work survives an Attempt stop: continue internally.
			return { op: "continue", reason: attempt.kind };
		case "waiting":
			// Genuinely needs external input: durably park (nonterminal).
			return { op: "suspend", detail: attempt.detail };
		case "cancelled":
			return { op: "cancel", detail: attempt.detail };
		case "failed":
			return { op: "close", status: "failed", detail: attempt.detail };
		case "provider_error":
			// A transient/permanent provider failure is NOT success and NOT (by
			// itself) execution failure — the Execution stays runnable so a fresh
			// Attempt (possibly another provider) can retry. The engine's provider
			// retry budget + guard_exhausted bound this so it cannot loop forever.
			return { op: "continue", reason: "provider_error" };
		case "guard_exhausted":
			// Budget spent with work remaining: honest non-success terminal. Never
			// verified. Represented as failed (repo's BLOCKED/INCONCLUSIVE map to
			// non-success at the Act lifecycle).
			return { op: "close", status: "failed", detail: attempt.detail ?? "guard budget exhausted" };
	}
}

/**
 * The runtime authority hook the live engine consumes (V1.1). It lets the
 * engine loop route every relevant Attempt termination through the durable
 * Execution lifecycle WITHOUT the engine itself knowing about Act/persistence.
 * runQuery supplies an Act-backed implementation; ephemeral/sub-agent callers
 * omit it and the engine keeps its legacy inline behavior (backward compatible).
 *
 * Contract:
 *   - baseVersion(): the Execution version (Act.cursor) the CURRENT Attempt
 *     began from. Captured at Attempt start; used as expectedCursor on commit.
 *   - advance(result): read the current committed Execution, call
 *     advanceExecution(execution, result), commit the resulting transition with
 *     stale-writer protection (expectedCursor = the Attempt's baseVersion), and
 *     return the decided ExecutionTransition for the engine to obey. On a stale
 *     base (another transition advanced the Execution) it returns {op:"stale"}
 *     and commits nothing.
 */
export interface ExecutionAuthority {
	baseVersion(): number;
	advance(result: AttemptResult): ExecutionTransition;
}

/** Observability event kinds for the runtime kernel (internal, not user-facing). */
export type ExecutionEventKind =
	| "attempt_started"
	| "attempt_finished"
	| "execution_continuing"
	| "execution_waiting"
	| "execution_completed"
	| "execution_failed"
	| "execution_cancelled"
	| "execution_recovered";

/** Map a decided transition to its observability event (for debug/telemetry). */
export function executionEventFor(t: ExecutionTransition): ExecutionEventKind {
	switch (t.op) {
		case "continue":
			return "execution_continuing";
		case "suspend":
			return "execution_waiting";
		case "cancel":
			return "execution_cancelled";
		case "stale":
			return "attempt_finished";
		case "close":
			return t.status === "verified" ? "execution_completed" : "execution_failed";
	}
}
