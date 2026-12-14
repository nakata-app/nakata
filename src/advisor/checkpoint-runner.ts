// Svelka Advisor — checkpoint runner (orchestration).
//
// This is the ONE thing the worker/harness calls. It:
//   1. Gates on config (enabled? this reason reviewed? budget left?).
//   2. Persists the checkpoint (store).
//   3. Asks the provider for a verdict, bounded by timeout + signal.
//   4. Records the verdict, emits events, and returns a deterministic OUTCOME.
//   5. On provider/timeout/error applies failureMode (open → CONTINUE-ish,
//      closed → BLOCK-ish) so the worker never deadlocks and never silently
//      trusts a missing advisor.
//
// Budget: a per-task counter of *reviews consumed* prevents the
// worker→REVISE→worker→REVISE… infinite loop. When the budget is exhausted the
// runner stops reviewing (skipped event) and lets the worker proceed.

import type { AdvisorConfig } from "./config.ts";
import {
	type AdvisorEventSink,
	advisorEvent,
	noopEventSink,
} from "./events.ts";
import type { AdvisorProvider } from "./provider.ts";
import type { AdvisorStore } from "./store.ts";
import type {
	AdvisorCheckpoint,
	AdvisorCheckpointReason,
	AdvisorVerdict,
} from "./types.ts";

/** What the worker should do next, derived deterministically from the verdict. */
export type AdvisorAction = "proceed" | "revise" | "stop" | "need_context";

export interface AdvisorOutcome {
	/** true when a verdict was actually produced (vs skipped/failed). */
	reviewed: boolean;
	action: AdvisorAction;
	verdict?: AdvisorVerdict;
	/** Human-readable reason for the action (esp. for skipped/failed). */
	note: string;
}

export interface RunCheckpointInput {
	checkpoint: AdvisorCheckpoint;
}

/** Result of the completion gate: may the worker actually complete the task? */
export interface CompletionGateResult {
	/** true → worker may complete; false → completion is denied/blocked. */
	allowed: boolean;
	/** The advisor outcome that produced this decision (undefined when disabled). */
	outcome?: AdvisorOutcome;
	note: string;
}

/** Fields the worker supplies when it believes the task is complete. */
export interface CompletionGateInput {
	taskId: string;
	goal: string;
	workerSummary?: string;
	changedFiles?: string[];
	tests?: AdvisorCheckpoint["tests"];
	metadata?: Record<string, unknown>;
}

/** Map a verdict kind to the deterministic worker action. */
export function actionForVerdict(v: AdvisorVerdict): AdvisorAction {
	switch (v.verdict) {
		case "CONTINUE":
			return "proceed";
		case "REVISE":
			return "revise";
		case "BLOCK":
			return "stop";
		case "NEEDS_CONTEXT":
			return "need_context";
	}
}

/** Whether this checkpoint reason is enabled by config. manual is always on. */
function reasonEnabled(reason: AdvisorCheckpointReason, cfg: AdvisorConfig): boolean {
	switch (reason) {
		case "plan_review":
			return cfg.reviewPlan;
		case "failure":
			return cfg.reviewFailures;
		case "final_audit":
			return cfg.reviewCompletion;
		case "architectural_decision":
			return true; // not separately gated in M1
		case "manual":
			return true;
	}
}

/**
 * Orchestrates advisor reviews for one task. One instance per task so the review
 * budget is scoped correctly.
 */
export class CheckpointRunner {
	private reviewsConsumed = 0;

	constructor(
		private readonly store: AdvisorStore,
		private readonly provider: AdvisorProvider,
		private readonly cfg: AdvisorConfig,
		private readonly emit: AdvisorEventSink = noopEventSink,
	) {}

	get budgetRemaining(): number {
		return Math.max(0, this.cfg.maxReviewsPerTask - this.reviewsConsumed);
	}

	/**
	 * COMPLETION GATE (reviewer rule R8). A worker that believes it is done calls
	 * THIS instead of completing directly. It raises a final_audit checkpoint and
	 * only returns allowed=true when the advisor's action is "proceed".
	 *
	 * CRITICAL: when the advisor is DISABLED (or the reason gate skips it), the
	 * gate allows completion immediately — the existing Svelka completion flow is
	 * byte-for-byte unchanged for users who never turn the advisor on.
	 *
	 * A worker just saying "task complete" can NOT bypass this: the harness routes
	 * completion through runCompletionGate, and only allowed=true completes.
	 */
	async runCompletionGate(
		input: CompletionGateInput,
		signal?: AbortSignal,
	): Promise<CompletionGateResult> {
		const checkpoint: AdvisorCheckpoint = {
			id: crypto.randomUUID(),
			taskId: input.taskId,
			createdAt: new Date().toISOString(),
			goal: input.goal,
			reason: "final_audit",
			...(input.workerSummary !== undefined && { workerSummary: input.workerSummary }),
			...(input.changedFiles !== undefined && { changedFiles: input.changedFiles }),
			...(input.tests !== undefined && { tests: input.tests }),
			...(input.metadata !== undefined && { metadata: input.metadata }),
		};
		const outcome = await this.run({ checkpoint }, signal);
		// The gate is decided by the ACTION, not merely by whether a verdict was
		// produced. This is what makes fail-closed real:
		//   - disabled / reason-gated / budget-exhausted → action "proceed" → allow
		//     (existing completion flow preserved for users without the advisor)
		//   - fail-closed on an unavailable provider     → action "stop"   → deny
		//   - CONTINUE → "proceed" → allow;  BLOCK/REVISE → deny
		const allowed = outcome.action === "proceed";
		const label = outcome.reviewed ? "advisor" : "gate";
		return {
			allowed,
			outcome,
			note: allowed
				? `completion allowed (${label}): ${outcome.note}`
				: `completion denied (${label}, ${outcome.verdict?.verdict ?? outcome.action}): ${outcome.note}`,
		};
	}

	/** Outcome when the advisor cannot produce a verdict, per failureMode. */
	private failOutcome(note: string): AdvisorOutcome {
		if (this.cfg.failureMode === "closed") {
			return { reviewed: false, action: "stop", note: `${note} (fail-closed)` };
		}
		return { reviewed: false, action: "proceed", note: `${note} (fail-open)` };
	}

	async run(input: RunCheckpointInput, signal?: AbortSignal): Promise<AdvisorOutcome> {
		const { checkpoint } = input;
		const base = {
			taskId: checkpoint.taskId,
			checkpointId: checkpoint.id,
			reason: checkpoint.reason,
			provider: this.provider.id,
		};

		if (!this.cfg.enabled) {
			this.emit(advisorEvent("advisor.review.skipped", { ...base, note: "advisor disabled" }));
			return { reviewed: false, action: "proceed", note: "advisor disabled" };
		}
		if (!reasonEnabled(checkpoint.reason, this.cfg)) {
			this.emit(advisorEvent("advisor.review.skipped", { ...base, note: "reason not reviewed" }));
			return { reviewed: false, action: "proceed", note: "reason not reviewed" };
		}
		if (this.budgetRemaining <= 0) {
			this.emit(advisorEvent("advisor.review.skipped", { ...base, note: "budget exhausted" }));
			return { reviewed: false, action: "proceed", note: "review budget exhausted" };
		}

		// Persist first: the checkpoint is the source of truth even if the
		// provider dies mid-review.
		this.store.createCheckpoint(checkpoint);
		this.emit(advisorEvent("advisor.checkpoint.created", base));
		this.emit(advisorEvent("advisor.review.requested", base));

		this.reviewsConsumed += 1;
		const started = Date.now();
		this.emit(advisorEvent("advisor.review.started", base));

		try {
			const verdict = await this.provider.requestReview(checkpoint, {
				timeoutMs: this.cfg.timeoutMs,
				signal,
			});
			// Persist through the store (validates checkpoint id, atomic write).
			const stored = this.store.submitVerdict(verdict);
			const durationMs = Date.now() - started;
			this.emit(
				advisorEvent("advisor.verdict.received", {
					...base,
					durationMs,
					verdict: stored.verdict,
					confidence: stored.confidence,
				}),
			);
			return {
				reviewed: true,
				action: actionForVerdict(stored),
				verdict: stored,
				note: stored.summary,
			};
		} catch (e) {
			const msg = (e as Error).message ?? String(e);
			const isTimeout = /timeout/i.test(msg);
			const isAbort = /abort/i.test(msg);
			this.emit(
				advisorEvent(isTimeout ? "advisor.review.timeout" : "advisor.review.failed", {
					...base,
					durationMs: Date.now() - started,
					note: msg,
				}),
			);
			// Abort (worker cancel / shutdown) is not a fail-mode decision: the
			// worker is going away. Surface as a stop without fail-closed labeling.
			if (isAbort) return { reviewed: false, action: "stop", note: `aborted: ${msg}` };
			return this.failOutcome(msg);
		}
	}
}
