// Run-scoped guard state for runAgent. These counters outlive a single turn
// (doom-loop and recovery budgets compare ACROSS turns), so they live in one
// mutable object the turn loop and its extracted halves share instead of as
// separate locals threaded through every call site.

import type { ToolCall } from "../types/core.ts";

/** Output-budget truncation retries. Doubling the allowance twice turns a
 *  16k budget into 64k, enough for a reasoning loop to finish AND answer. */
export const MAX_BUDGET_ESCALATIONS = 2;
export const MAX_ESCALATED_OUTPUT_TOKENS = 65_536;

/** A single safe tool call still running while the next provider turn is sampled. */
export type AsyncPendingBatch = { calls: ToolCall[]; operations: Array<{ index: number; operationId: string }>; startedAt: number };

export interface TurnGuardState {
	// Doom loop detection: a model calling the same tool with the same args
	// TURN AFTER TURN without making progress. Tracked as one signature PER
	// TURN (not per call) and OUTSIDE the turn loop so it survives across
	// turns, two things a prior version got backwards: keying per-call let 3
	// concurrency-safe calls in a SINGLE turn (a legitimate parallel fan-out,
	// e.g. three Reads) false-positive as a loop, while resetting the tracker
	// inside the turn loop meant it could never actually see a REPEATED turn.
	lastTurnSignature: string;
	identicalTurnStreak: number;
	/** Bounded history for period-2/3 loops; cleared on steering/finalization. */
	recentTurnSignatures: string[];
	doomWarned: boolean;
	lastPollSignature: string;
	lastPollResultFingerprint: string;
	identicalPollStreak: number;
	pollWarned: boolean;
	completionAttempt: number;
	// B1 verification gate (opt-in, SVELKA_VERIFY_GATE=1): corrective passes
	// already spent, and whether a persistent FAIL after the retry cap must
	// downgrade the final VERIFIED to evidence-unconfirmed. Both stay inert
	// (0 / false) whenever the gate is off, so the legacy path is unchanged.
	verifyGateRetries: number;
	verifyGateUnconfirmed: boolean;
	// A provider can return an empty `done` immediately after tool results. That
	// is neither a final answer nor evidence that the task is complete. Give it
	// one bounded chance to consume those results before reporting the failure.
	completedToolCalls: number;
	emptyPostToolNudges: number;
	// Last-resort empty-answer recovery: once the heuristic STEER_MISSING_ANSWER
	// budget is spent and the provider is still returning empty text, first strip
	// every tool out. Some OpenAI-compatible routes occasionally end a healthy
	// stream with a normal stop but no content; that is a provider sampling
	// anomaly, not proof that the task failed. After the first tool-free attempt,
	// allow a small independently bounded number of fresh tool-free resamples
	// before failing closed. This keeps mutations unreplayable and prevents loops.
	forceToolFreeNextAttempt: boolean;
	forceToolFreeAttemptUsed: boolean;
	// A reasoning model can spend its whole completion budget in the thinking
	// channel and stop with finish_reason=length and no text. Re-sending the
	// identical request reproduces the identical truncation, so grow the budget
	// instead of burning the recovery budget on a doomed retry.
	maxTokensForAttempt: number;
	budgetEscalations: number;
	emptyStopProviderRecoveries: number;
	// Continuation-intent texts seen this run (gate-independent). Unbounded: a
	// model that announces work but never calls a tool is nudged until it acts.
	// The only stop is a genuine repetition loop (the same continuation sentence
	// restated), detected below; that ends the run as a visible error, never a
	// silent VERIFIED.
	continuationTexts: string[];
	// Reasoning-loop nudge issued this run. One only: a model that restates the
	// same sentence in thinking gets steered once, never stopped, never nagged.
	reasoningLoopWarned: boolean;
	// Stop-hook continuation is semantic policy, not a model heuristic. Keep a
	// small no-progress guard independent of maxTurns (whose default is unbounded).
	stopHookActive: boolean;
	lastStopHookPrompt: string;
	repeatedStopHookBlocks: number;
	// A detached tool batch whose results join history at the next turn boundary.
	asyncPending: AsyncPendingBatch | undefined;
	lastBackgroundSnapshot?: import("../tools/background-wait.ts").BackgroundSnapshot;
}

export function createTurnGuardState(maxTokens: number): TurnGuardState {
	return {
		lastTurnSignature: "",
		identicalTurnStreak: 0,
		recentTurnSignatures: [],
		doomWarned: false,
		lastPollSignature: "",
		lastPollResultFingerprint: "",
		identicalPollStreak: 0,
		pollWarned: false,
		completionAttempt: 0,
		verifyGateRetries: 0,
		verifyGateUnconfirmed: false,
		completedToolCalls: 0,
		emptyPostToolNudges: 0,
		forceToolFreeNextAttempt: false,
		forceToolFreeAttemptUsed: false,
		maxTokensForAttempt: maxTokens,
		budgetEscalations: 0,
		emptyStopProviderRecoveries: 0,
		continuationTexts: [],
		reasoningLoopWarned: false,
		stopHookActive: false,
		lastStopHookPrompt: "",
		repeatedStopHookBlocks: 0,
		asyncPending: undefined,
	};
}
