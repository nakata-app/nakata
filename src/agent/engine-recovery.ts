// Provider failure recovery (reasoning loop, post-tool transport reconcile,
// context-window overflow shrink, transport socket stall) and output length
// continuation state machine extracted from src/agent/engine.ts.

import type { ConversationMessage, TokenUsage } from "../types/core.ts";
import { learnedContextWindow, parseContextLimit, rememberContextWindow } from "./context-window.ts";
import type { EngineEvent } from "./engine-events.ts";
import type { LifecycleEvent, ProviderAttemptMetadata } from "./lifecycle.ts";
import {
	MAX_BUDGET_ESCALATIONS,
	MAX_ESCALATED_OUTPUT_TOKENS,
	type TurnGuardState,
} from "./turn-guard.ts";

export interface ProviderFailureSnapshot {
	deferred?: boolean;
	recoverable?: boolean;
	reason?: string;
	hadVisibleOutput?: boolean;
	errorEvent?: EngineEvent;
}

export type EmitLifecycleFn = (
	state: LifecycleEvent["state"],
	options?: {
		terminal?: boolean;
		status?: LifecycleEvent["status"];
		reason?: string;
		attempt?: ProviderAttemptMetadata;
	},
) => EngineEvent;

export interface EngineRecoveryState {
	postToolBoundaryPending: boolean;
	postToolProviderRecoveries: number;
	reasoningLoopProviderRecoveries: number;
	transportStallRecoveries: number;
	contextOverflowRecoveries: number;
	contextOverflowScale: number;
	workingSetSummaryPending: boolean;
	workingSetSummaryDisabled: boolean;
	reconcileOnlyNextAttempt: boolean;
	lengthContinuations: number;
	lastLengthTextTail: string;
	readonly maxEmptyStopRecoveries: number;
}

function parseBoundedIntEnv(name: string, fallback: number): number {
	const raw = process.env[name];
	if (raw === undefined) return fallback;
	const n = Number(raw);
	return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

export function createEngineRecoveryState(): EngineRecoveryState {
	return {
		postToolBoundaryPending: false,
		postToolProviderRecoveries: 0,
		reasoningLoopProviderRecoveries: 0,
		transportStallRecoveries: 0,
		contextOverflowRecoveries: 0,
		contextOverflowScale: 1,
		workingSetSummaryPending: false,
		workingSetSummaryDisabled: false,
		reconcileOnlyNextAttempt: false,
		lengthContinuations: 0,
		lastLengthTextTail: "\0",
		maxEmptyStopRecoveries: parseBoundedIntEnv("SVELKA_EMPTY_STOP_PROVIDER_RECOVERY_ATTEMPTS", 2),
	};
}

export type FailureRecoveryAction =
	| {
			action: "retry";
			reason:
				| "provider_reasoning_loop"
				| "post_tool_provider_failure"
				| "context_overflow"
				| "provider_transport_stall";
			consumeTurn: boolean;
	  }
	| { action: "abort" };

export function decideProviderFailureRecovery(
	state: EngineRecoveryState,
	failure: ProviderFailureSnapshot,
	opts: { model: string; deadline: number | null; signal?: AbortSignal },
): FailureRecoveryAction {
	const withinRunDeadline = opts.deadline === null || Date.now() < opts.deadline;
	if (!failure.deferred || !failure.recoverable || opts.signal?.aborted || !withinRunDeadline) {
		return { action: "abort" };
	}

	const maxReasoningLoops = 2;
	if (
		failure.reason === "reasoning_loop" &&
		failure.hadVisibleOutput !== true &&
		state.reasoningLoopProviderRecoveries < maxReasoningLoops
	) {
		state.reasoningLoopProviderRecoveries += 1;
		return { action: "retry", reason: "provider_reasoning_loop", consumeTurn: true };
	}

	const maxPostToolRecoveries = parseBoundedIntEnv(
		"SVELKA_POST_TOOL_PROVIDER_RECOVERY_ATTEMPTS",
		1,
	);
	if (
		failure.hadVisibleOutput !== true &&
		state.postToolBoundaryPending &&
		state.postToolProviderRecoveries < maxPostToolRecoveries
	) {
		state.postToolProviderRecoveries += 1;
		state.reconcileOnlyNextAttempt = true;
		return { action: "retry", reason: "post_tool_provider_failure", consumeTurn: true };
	}

	const maxContextOverflows = 3;
	const contextOverflowShrink = 0.7;
	if (
		failure.reason === "context_overflow" &&
		state.contextOverflowRecoveries < maxContextOverflows
	) {
		state.contextOverflowRecoveries += 1;
		const limit = parseContextLimit(
			failure.errorEvent?.type === "error" ? failure.errorEvent.error : undefined,
		);
		const knownWindow = learnedContextWindow(opts.model);
		if (limit !== undefined && (knownWindow === undefined || limit < knownWindow)) {
			rememberContextWindow(opts.model, limit);
		} else {
			state.contextOverflowScale *= contextOverflowShrink;
		}
		return { action: "retry", reason: "context_overflow", consumeTurn: true };
	}

	const maxTransportStalls = parseBoundedIntEnv("SVELKA_TRANSPORT_STALL_RECOVERY_ATTEMPTS", 2);
	const stalledTransport =
		failure.errorEvent?.type === "error" &&
		/\bstream stalled\b|\bno data for \d+s\b/i.test(failure.errorEvent.error ?? "");
	if (
		stalledTransport &&
		failure.hadVisibleOutput !== true &&
		state.transportStallRecoveries < maxTransportStalls
	) {
		state.transportStallRecoveries += 1;
		return { action: "retry", reason: "provider_transport_stall", consumeTurn: false };
	}

	return { action: "abort" };
}

export function resetRecoveryCountersOnResponse(
	state: EngineRecoveryState,
	response: { assistantText: string; endTurn?: boolean },
): void {
	const wasReconcileOnly = state.reconcileOnlyNextAttempt;
	state.postToolBoundaryPending = false;
	state.postToolProviderRecoveries = 0;
	state.reasoningLoopProviderRecoveries = 0;
	state.transportStallRecoveries = 0;
	state.contextOverflowRecoveries = 0;
	if (!wasReconcileOnly || response.assistantText.trim() !== "" || response.endTurn === false) {
		state.reconcileOnlyNextAttempt = false;
	}
}

export function handleLengthContinuation(deps: {
	state: EngineRecoveryState;
	guard: TurnGuardState;
	assistantText: string;
	droppedToolCallNames?: string[];
	messages: ConversationMessage[];
	totalUsage: TokenUsage;
	attemptMetadata: ProviderAttemptMetadata;
	emitLifecycle: EmitLifecycleFn;
	trySteer: (text: string) => boolean;
}): { outcome: "continue" | "abort"; events: EngineEvent[] } {
	const {
		state,
		guard,
		assistantText,
		droppedToolCallNames,
		messages,
		totalUsage,
		attemptMetadata,
		emitLifecycle,
		trySteer,
	} = deps;
	const maxLengthContinuations = Number(process.env.SVELKA_MAX_LENGTH_CONTINUATIONS) || 3;
	const currentTail = assistantText.trim().slice(-200);
	const madeProgress =
		assistantText.trim().length === 0 || currentTail !== state.lastLengthTextTail;
	state.lastLengthTextTail = currentTail;

	if (assistantText.trim().length === 0 && guard.budgetEscalations < MAX_BUDGET_ESCALATIONS) {
		guard.budgetEscalations += 1;
		guard.maxTokensForAttempt = Math.min(
			guard.maxTokensForAttempt * 2,
			MAX_ESCALATED_OUTPUT_TOKENS,
		);
	}
	if (!madeProgress) {
		return {
			outcome: "abort",
			events: [
				emitLifecycle("failed", {
					terminal: true,
					attempt: attemptMetadata,
					reason: "output_truncated_no_progress",
				}),
				{
					type: "error",
					outcome: "INCONCLUSIVE",
					error:
						"provider output remained truncated without forward progress; completion is unconfirmed",
					usage: totalUsage,
					messages: [...messages],
				},
			],
		};
	}
	if (state.lengthContinuations >= maxLengthContinuations) {
		return {
			outcome: "abort",
			events: [
				emitLifecycle("failed", {
					terminal: true,
					attempt: attemptMetadata,
					reason: "output_truncated_budget_exhausted",
				}),
				{
					type: "error",
					outcome: "INCONCLUSIVE",
					error: `provider output remained truncated after ${state.lengthContinuations} continuation attempts; completion is unconfirmed`,
					usage: totalUsage,
					messages: [...messages],
				},
			],
		};
	}

	state.lengthContinuations += 1;
	const lifecycleEv = emitLifecycle("recovering", {
		attempt: attemptMetadata,
		reason: "output_truncated",
	});
	const steerText =
		droppedToolCallNames && droppedToolCallNames.length > 0
			? state.lengthContinuations >= 2
				? `[system] Your previous tool call(s) (${droppedToolCallNames.join(", ")}) were cut off again by the output token limit and were NOT executed. Stop sending large tool payloads. Perform the minimal change in small chunks (under ~120 lines per call) or report the concrete blocker.`
				: `[system] Your previous tool call(s) (${droppedToolCallNames.join(", ")}) were cut off by the output token limit (length) and were NOT executed. Do not resend the same oversized call in one piece. Split the change into smaller Edit/Write calls or briefly shorten reasoning before calling the tool.`
			: state.lengthContinuations >= 2
				? "[system] Your previous answer was cut off again. Do NOT reproduce or continue the long text. Wrap up now: state only the final answer or, if an artifact is needed, write it to a file with a tool call instead of printing it. Finish in a few sentences."
				: "[system] Your previous answer was cut off. Continue from exactly where it ended, complete the interrupted sentence, then finish. Do not repeat anything already written.";
	if (!trySteer(steerText)) {
		return {
			outcome: "abort",
			events: [
				lifecycleEv,
				emitLifecycle("failed", {
					terminal: true,
					attempt: attemptMetadata,
					reason: "output_truncated_steering_budget_exhausted",
				}),
				{
					type: "error",
					outcome: "INCONCLUSIVE",
					error:
						"provider output was truncated and the continuation budget was exhausted; completion is unconfirmed",
					usage: totalUsage,
					messages: [...messages],
				},
			],
		};
	}
	return { outcome: "continue", events: [lifecycleEv] };
}
