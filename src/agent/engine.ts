// Svelka agent engine, the main agentic loop. Wave-0 minimal.
// Drives: provider stream -> collect text/thinking/tool_calls -> execute tools ->
// append results -> loop until the model stops calling tools. Emits a neutral
// EngineEvent stream any consumer (smoke now, TUI later) adapts to.
import type { ExecutionAuthority } from "../act/execution.ts";
import type { CompletionGate } from "../evolution/types.ts";
import type { LLMProvider } from "../provider/provider.ts";
import { incrementCounter, startSpan } from "../telemetry/index.ts";
import type {
	ConversationMessage,
	TokenUsage,
	ToolDefinition,
} from "../types/core.ts";
import { type ActionPolicy, resolveActionDecision } from "./action-policy.ts";
import type { AdaptivePolicy } from "./adaptive-policy.ts";
import { turnToolSignature } from "./doom-loop.ts";
import type { EngineEvent } from "./engine-events.ts";
import {
	createEngineRecoveryState,
	decideProviderFailureRecovery,
	handleLengthContinuation,
	resetRecoveryCountersOnResponse,
} from "./engine-recovery.ts";
import {
	computeAdaptiveTurnExtension,
	createEngineStallTracker,
	evaluatePostToolGuards,
	evaluatePreToolGuards,
	isNonBlockingBashPollCall,
	wrapMalformedToolGuard,
} from "./engine-stall-guards.ts";
import {
	messageListChars,
	prepareProviderWorkingSet,
	resolveEngineRunLimits,
} from "./engine-working-set.ts";
import { truncateWithDiagnostics } from "./compaction-trim.ts";
import type {
	LifecycleEvent,
	ProviderAttemptMetadata,
} from "./lifecycle.ts";
import { LocalToolOperationManager, type ToolOperationManager } from "./operation-runtime.ts";
import { readProviderAttemptLimits, runProviderAttempt } from "./provider-attempt.ts";
import { EMPTY_POST_TOOL_NUDGE_LIMIT, SILENT_TOOL_THRESHOLD, steerBudgetOverride, steerProfileFor } from "./steer-policy.ts";
import { type ToolExecutor, type ToolResult, type ToolRunner } from "./tool-execution.ts";
import { finalizeTurn } from "./turn-finalize.ts";
import { createTurnGuardState } from "./turn-guard.ts";
import { drainSteer, drainSystem, executeToolTurn, maybeYieldToUi } from "./turn-loop.ts";
import {
	createToolDeadlineSignal,
	createWallClockBudget,
	evaluateWallClockBudget,
	type WallClockBudgetOptions,
} from "./wall-clock-budget.ts";

// Preserve the public engine API while implementations own their contracts.
export type { EngineEvent } from "./engine-events.ts";
export type { ToolExecutor, ToolRunner, ToolResult, GateOutcome } from "./tool-execution.ts";
export { withStallGuard } from "./stream-guard.ts";
export {
	runBestOfN,
	evaluateRolloutCandidate,
	selectBestCandidate,
	type BestOfNOptions,
	type BestOfNResult,
	type RolloutCandidate,
} from "./rollout.ts";


export interface RunAgentOptions {
	provider: LLMProvider;
	systemPrompt: string;
	model: string;
	maxTokens: number;
	/** Stable conversation/session identifier forwarded to providers for sticky KV caching. */
	cacheSessionId?: string;
	/** Known real prompt token count from the preceding turn (avoids cold 2.5 chars/tok overestimate). */
	initialContextTokens?: number;
	/** Message character weight corresponding to initialContextTokens. */
	initialContextChars?: number;
	/** Optional observer invoked with the exact provider request payload right before dispatch. */
	onProviderRequest?: (snapshot: {
		model: string;
		systemPrompt: string;
		messages: ConversationMessage[];
		tools: ToolDefinition[];
		reasoningEffort?: "low" | "medium" | "high" | "xhigh" | "max" | "ultracode";
	}) => void;
	/** Total estimated context budget, including input and reserved output.
	 * Defaults to SVELKA_CONTEXT_WINDOW_TOKENS or the local 150k safety limit. */
	maxContextTokens?: number;
	summarizeWorkingSet?: (messages: ConversationMessage[]) => Promise<ConversationMessage[]>;
	/** Current task plan, injected fresh into each provider turn (never persisted
	 *  to history) so the live plan replaces the previous copy instead of piling up. */
	currentPlan?: () => string | undefined;
	/** Per-turn reasoning effort override (overrides provider config baseline). */
	reasoningEffort?: "low" | "medium" | "high" | "xhigh" | "max" | "ultracode";
	/**
	 * Tool schemas sent to the provider each turn. Pass a getter so mid-run
	 * registration (EnableMcp) appears on the next provider call without
	 * restarting the agent loop.
	 */
	tools: ToolDefinition[] | (() => ToolDefinition[]);
	toolChoice?: "auto" | "required" | "none";
	/**
	 * When enabled, tool-suppressed passes (reconcile, input-budget finalization, empty-answer recovery)
	 * keep the tool schema intact and pass toolChoice: "none" rather than replacing tools with [].
	 * This preserves the wire-level prefix (tools -> system -> messages) and stops prompt cache breaks.
	 */
	prefixStableTools?: boolean;
	executeTool: ToolExecutor;
	/**
	 * Optional two-phase runner enabling parallel tool execution. When present,
	 * the engine gates calls serially then overlaps concurrency-safe executions
	 * (results displayed on completion, history kept in input order) and `executeTool` is unused.
	 * When absent, the legacy serial `executeTool` path runs (unchanged).
	 */
	toolRunner?: ToolRunner;
	messages: ConversationMessage[];
	maxTurns?: number;
	/** Override silent-tool narration threshold (0 suppresses mid-turn prose nudges). */
	silentToolThreshold?: number;
	/** Wall-clock budget (ms) for the whole loop (Auto Mode Timer). Checked at each
	 * turn boundary; the loop stops with a time-limit error once exceeded. Undefined
	 * or <=0 means no time limit. Complements maxTurns (count-based). */
	maxMs?: number;
	/** Optional overrides for wall-clock pacing/finalization thresholds. */
	wallClockBudgetOptions?: WallClockBudgetOptions;
	signal?: AbortSignal;
	/**
	 * Soft steering: pull any user messages the caller queued WHILE this run was
	 * in flight. Called at each safe boundary (turn start, and just before the run
	 * would end). Returning + clearing them here folds them into the conversation
	 * so the model sees them on the next provider call and can change course, with
	 * NO tool work thrown away. This is the cooperative counterpart to the hard
	 * `signal` abort (Esc): abort kills the turn, this absorbs the message instead.
	 * Undefined = no soft steering (legacy behaviour).
	 */
	drainPendingUserMessages?: () => string[];
	/** Trusted host notifications, inserted with system role at the same safe boundaries. */
	drainPendingSystemMessages?: () => string[];
	/** Wait for already-started background work before ending the parent turn. */
	waitForPendingUserMessages?: (signal?: AbortSignal) => Promise<string[]>;
	/**
	 * Provider-only steering interrupt. Queuing a message aborts the current
	 * provider stream so the next provider call can see it immediately, while
	 * preserving partial text and never aborting in-flight tool execution.
	 */
	steering?: {
		signal: () => AbortSignal;
		acknowledge: () => void;
	};
	/** Shared completion policy used by TUI, headless and ACP through runQuery. */
	completionGate?: CompletionGate;
	/**
	 * V1.1: the durable Execution lifecycle authority. When present, the engine
	 * routes every no-tool Attempt termination through it: it classifies the gate
	 * decision into an AttemptResult, the authority runs advanceExecution against
	 * the committed Execution (Act) with stale-writer protection, and the engine
	 * OBEYS the returned ExecutionTransition (continue / close / suspend / stale).
	 * Absent (sub-agents / ephemeral runs with no session/Act) => the legacy inline
	 * behavior below is used, unchanged.
	 */
	executionAuthority?: ExecutionAuthority;
	/** Agent-lifetime operation manager. One manager spans tool batches/turns. */
	operationManager?: ToolOperationManager;
	/** Optional deterministic low-latency action selector. Invalid/unknown decisions fall back to the provider. */
	actionPolicy?: ActionPolicy;
	/** Bounded execution-policy search. Historical policy is advisory and can switch on semantic stall. */
	executionPolicy?: AdaptivePolicy;
	/**
	 * Opt-in engine-side verification gate (B1, Reflexion arXiv:2303.11366).
	 * Runs independent cross-model verification before terminal done.
	 * If omitted, reads NAKATA_VERIFY_GATE or SVELKA_VERIFY_GATE environment variables.
	 */
	verifyGate?: boolean;
	/** Optional verifier model override. Defaults to smallFastModel(model). */
	verifierModel?: string;
	/** If true, treats PARTIAL verdicts as requiring a corrective Reflexion retry. */
	verifyGateStrict?: boolean;
	/** Maximum corrective Reflexion passes on FAIL (or PARTIAL when strict) before unconfirmed done. Default: 1. */
	verifyGateMaxRetries?: number;
	/**
	 * Adaptive turn budget policy (arXiv 2506.12928 / HARNESS_VALUE_PLAN).
	 * If the agent is actively productive without semantic stalls as it nears maxTurns,
	 * it receives bounded extensions up to adaptiveMaxTurns.
	 * Default: off unless NAKATA_ADAPTIVE_TURNS=1 / SVELKA_ADAPTIVE_TURNS=1 or opts.adaptiveTurns=true.
	 */
	adaptiveTurns?: boolean;
	adaptiveMaxTurns?: number;
	/**
	 * How the engine reacts to repeated tool loops/stalls.
	 * - "stop" (default): fails closed with `error: doom loop detected`.
	 * - "recover": pauses tools for one tool-free summary turn (`toolChoice: "none"`)
	 *   so interactive CLI sessions answer cleanly instead of aborting with `failed`.
	 */
	doomLoopPolicy?: "stop" | "recover";
	/**
	 * How the engine reacts as a finite `maxTurns` budget approaches exhaustion.
	 * - "stop" (default): stops at `maxTurns` with `max turns (N) exceeded`.
	 * - "finalize": warns 2 turns before the cap and disables tools on the final
	 *   turn so bounded workers synthesize a structured answer instead of aborting
	 *   mid-tool-loop.
	 */
	turnBudgetPolicy?: "stop" | "finalize";
	/** Stop hook. A blocked stop with corrective context re-drives
	 * sampling in the same task; an ordinary/explicit stop allows termination. */
	stopHook?: (input: {
		stopHookActive: boolean;
		lastAgentMessage?: string;
	}) => Promise<{
		blocked: boolean;
		stop: boolean;
		reason?: string;
		stopReason?: string;
		additionalContext?: string;
	}>;
}

/**
 * Append-time tool-result cap. Truncating aged results LATER (in
 * prepareProviderWorkingSet) rewrites the conversation prefix and kills the
 * provider KV/prompt cache on every cap crossing (see ~/.svelka/cache-breaks.jsonl:
 * "message prefix rewritten" dominates). Cutting ONCE at append time keeps the
 * stored history final: later trims find nothing to change and the prefix
 * hash stays stable across turns. Aligned with the default aged cap (60K).
 */
const APPEND_TOOL_RESULT_CHARS = Number(process.env.NAKATA_APPEND_TOOL_RESULT_CHARS) || 60_000;

function capToolResult(result: ToolResult): ToolResult {
	return result.content.length > APPEND_TOOL_RESULT_CHARS
		? { ...result, content: truncateWithDiagnostics(result.content, APPEND_TOOL_RESULT_CHARS) }
		: result;
}

export async function* runAgent(
	opts: RunAgentOptions,
): AsyncGenerator<EngineEvent> {
	const {
		initialMaxTurns,
		isAdaptiveTurnsEnabled,
		adaptiveTurnsCap,
		maxRunInputTokens,
	} = resolveEngineRunLimits(opts);
	if (process.env.SVELKA_DEBUG_RENDERLOOP === "1") {
		const fs = await import("node:fs");
		fs.appendFileSync("/tmp/nakata-spin.log", `${Date.now()} engine.enter turns=${opts.maxTurns ?? initialMaxTurns}\n`);
	}
	let messages: ConversationMessage[] = [...opts.messages];
	let currentMaxTurns = initialMaxTurns;
	let inputBudgetFinalizing = false;
	let turnBudgetWarnedAtCap = -1;
	let turnBudgetFinalizing = false;
	const wallClockBudget = createWallClockBudget(opts.maxMs, Date.now(), opts.wallClockBudgetOptions);
	const deadline = wallClockBudget ? wallClockBudget.deadlineMs : null;
	const totalUsage: TokenUsage = {
		input: 0,
		output: 0,
		cacheHit: 0,
		cacheMiss: 0,
	};
	let lastInput =
		opts.initialContextTokens && opts.initialContextTokens > 0
			? opts.initialContextTokens
			: 0;
	let lastMeasuredChars =
		lastInput > 0 && opts.initialContextChars && opts.initialContextChars > 0
			? opts.initialContextChars
			: 0;
	const providerLimits = readProviderAttemptLimits();

	const runSpan = startSpan("agent.run", {
		model: opts.model,
		maxTurns: initialMaxTurns,
	});

	const guard = createTurnGuardState(opts.maxTokens);
	const stallTracker = createEngineStallTracker(opts.executionPolicy);
	const recovery = createEngineRecoveryState();
	// Unified steering budget shared across guards.
	const steerProfile = steerProfileFor(opts.model);
	let steerLeft = steerBudgetOverride() ?? steerProfile.budget;
	const effectiveSilentThreshold =
		opts.silentToolThreshold !== undefined
			? Math.max(0, opts.silentToolThreshold)
			: steerProfile.silentOff
				? 0
				: SILENT_TOOL_THRESHOLD;
	const effectiveEmptyLimit = Math.min(EMPTY_POST_TOOL_NUDGE_LIMIT, steerProfile.emptyLimit);
	let deferredSteering: ConversationMessage[] | undefined;
	let deferredSystems: ConversationMessage[] | undefined;
	const persistedSteered = new WeakSet<ConversationMessage>();
	const operationManager = opts.operationManager ?? new LocalToolOperationManager();
	const ASYNC_TOOL_GRACE_ENV = process.env.SVELKA_ASYNC_TOOL_GRACE_MS;
	const ASYNC_TOOL_GRACE_FIXED = ASYNC_TOOL_GRACE_ENV !== undefined ? Math.max(0, Number(ASYNC_TOOL_GRACE_ENV) || 0) : undefined;
	let asyncGraceEstimateMs: number | undefined;
	const resolveGraceMs = () => ASYNC_TOOL_GRACE_FIXED ?? asyncGraceEstimateMs ?? 1000;
	const noteToolSampleMs = (ms: number) => {
		if (ASYNC_TOOL_GRACE_FIXED !== undefined) return;
		const sample = Math.max(0, Math.min(5000, ms));
		asyncGraceEstimateMs = asyncGraceEstimateMs === undefined
			? Math.max(50, Math.min(1000, sample))
			: Math.max(50, Math.min(1000, Math.round(asyncGraceEstimateMs * 0.7 + sample * 0.3)));
	};
	const trySteer = (text: string): boolean => {
		if (steerLeft <= 0) return false;
		steerLeft--;
		(deferredSteering ?? messages).push({ type: "user", content: text });
		return true;
	};
	let lifecycleSequence = 0;
	let attemptNumber = 0;
	let attemptId = `attempt-${Date.now()}`;
	const emitLifecycle = (
		state: LifecycleEvent["state"],
		options: {
			terminal?: boolean;
			status?: LifecycleEvent["status"];
			reason?: string;
			attempt?: ProviderAttemptMetadata;
		} = {},
	): EngineEvent => ({
		type: "lifecycle",
		lifecycle: {
			sequence: lifecycleSequence++,
			at: Date.now(),
			state,
			terminal: options.terminal ?? false,
			status: options.status,
			reason: options.reason,
			attempt: options.attempt ?? {
				attemptId,
				attemptNumber,
				provider: opts.provider.type,
			},
		},
	});

	const resetDoomStreakForSteer = (): void => {
		guard.identicalTurnStreak = 0;
		guard.lastTurnSignature = "";
		guard.recentTurnSignatures = [];
	};

	const pullPendingBoundaries = (deferAsync: boolean): EngineEvent[] => {
		const emitted: EngineEvent[] = [];
		for (const m of drainSteer(opts)) {
			const steeredMessage: ConversationMessage = { type: "user", content: m };
			persistedSteered.add(steeredMessage);
			if (deferAsync && guard.asyncPending) (deferredSteering ??= []).push(steeredMessage);
			else messages.push(steeredMessage);
			emitted.push({ type: "steered", content: m });
			resetDoomStreakForSteer();
		}
		for (const m of drainSystem(opts)) {
			const notice: ConversationMessage = { type: "system", content: m };
			if (deferAsync && guard.asyncPending) {
				(deferredSystems ??= []).push(notice);
			} else {
				messages.push(notice);
				emitted.push({ type: "context_message", contextMessage: notice });
			}
		}
		return emitted;
	};

	try {
		for (let turn = 0; turn < currentMaxTurns; turn++) {
			const turnStartTime = Date.now();
			attemptNumber = turn;
			attemptId = `attempt-${turn}-${turnStartTime}`;
			const turnSpan = startSpan("agent.turn", { turn });
			yield { type: "turn_started", startedAt: turnStartTime };
			yield emitLifecycle("provider_wait", { attempt: { attemptId, attemptNumber, provider: opts.provider.type } });
			if (deadline !== null && Date.now() > deadline) {
				yield {
					type: "error",
					error: `time limit (${opts.maxMs}ms) exceeded`,
					usage: totalUsage,
					messages: [...messages],
				};
				return;
			}
			for (const steeredEv of pullPendingBoundaries(true)) {
				yield steeredEv;
			}
			let skipToolReason: string | undefined;
			let stopAfterTools = false;

			if (!inputBudgetFinalizing && !guard.asyncPending && totalUsage.input >= maxRunInputTokens) {
				inputBudgetFinalizing = true;
				const notice: ConversationMessage = {
					type: "system",
					content: `Cumulative input budget reached (${totalUsage.input} tokens). Finalize the answer from the evidence already gathered and clearly mark anything still unverified.`,
				};
				messages.push(notice);
				yield { type: "context_message", contextMessage: notice };
			}
			if (wallClockBudget && !guard.asyncPending) {
				const budgetDecision = evaluateWallClockBudget(wallClockBudget);
				if (budgetDecision) {
					const notice: ConversationMessage = { type: "system", content: budgetDecision.message };
					messages.push(notice);
					yield { type: "context_message", contextMessage: notice };
				}
			}
			const canExtendTurns = isAdaptiveTurnsEnabled && currentMaxTurns < adaptiveTurnsCap;
			if (
				opts.turnBudgetPolicy === "finalize" &&
				!guard.asyncPending &&
				Number.isFinite(currentMaxTurns) &&
				currentMaxTurns >= 2
			) {
				const remainingTurns = currentMaxTurns - turn;
				if (remainingTurns === 1 && !canExtendTurns) {
					if (!turnBudgetFinalizing) {
						turnBudgetFinalizing = true;
						const notice: ConversationMessage = {
							type: "system",
							content: `[system] Final turn (${turn + 1}/${currentMaxTurns}). Tools are disabled for this turn: synthesize everything you have already gathered into your final response in the required format, and clearly mark anything unverified.`,
						};
						messages.push(notice);
						yield { type: "context_message", contextMessage: notice };
					}
				} else if (
					remainingTurns === 2 &&
					currentMaxTurns >= 4 &&
					!canExtendTurns &&
					turnBudgetWarnedAtCap !== currentMaxTurns
				) {
					turnBudgetWarnedAtCap = currentMaxTurns;
					const notice: ConversationMessage = {
						type: "system",
						content: `[system] Turn budget warning: 2 turns left (${turn + 1}/${currentMaxTurns}). Finish your last targeted lookup now and prepare your final answer on the next turn.`,
					};
					messages.push(notice);
					yield { type: "context_message", contextMessage: notice };
				}
			}

			let toolsForTurn: ToolDefinition[];
			let suppressTools = false;
			let toolChoiceForTurn: "auto" | "required" | "none" | undefined;
			let providerMessages: ConversationMessage[];
			if (process.env.SVELKA_DEBUG_RENDERLOOP === "1") {
				const fs = await import("node:fs");
				fs.appendFileSync("/tmp/nakata-spin.log", `${Date.now()} engine.provider-complete-call\n`);
			}
			try {
				const workingSet = await prepareProviderWorkingSet({
					opts,
					messages,
					guard,
					operationManager,
					deferredSteering,
					deferredSystems,
					lastInput,
					lastMeasuredChars: lastInput > 0 && lastMeasuredChars > 0 ? lastMeasuredChars : undefined,
					inputBudgetFinalizing,
					wallClockFinalizing: Boolean(wallClockBudget?.finalizing),
					turnBudgetFinalizing,
					reconcileOnlyNextAttempt: recovery.reconcileOnlyNextAttempt,
					contextOverflowScale: recovery.contextOverflowScale,
					workingSetSummaryPending: recovery.workingSetSummaryPending,
					workingSetSummaryDisabled: recovery.workingSetSummaryDisabled,
				});
				messages = workingSet.messages;
				toolsForTurn = workingSet.toolsForTurn;
				suppressTools = workingSet.suppressTools;
				toolChoiceForTurn = workingSet.toolChoiceForTurn;
				providerMessages = workingSet.providerMessages;
				recovery.workingSetSummaryPending = workingSet.workingSetSummaryPending;
				recovery.workingSetSummaryDisabled = workingSet.workingSetSummaryDisabled;
			} catch (error) {
				yield { type: "error", error: error instanceof Error ? error.message : String(error), usage: totalUsage, messages: [...messages] };
				return;
			}

			const attemptMetadata: ProviderAttemptMetadata = { attemptId, attemptNumber, provider: opts.provider.type };
			const directDecision = (opts.actionPolicy && !suppressTools)
				? await opts.actionPolicy.select({ messages: providerMessages, tools: toolsForTurn, turn })
				: null;
			const directCall = !suppressTools ? resolveActionDecision(directDecision, toolsForTurn, turn) : null;
			const sentChars = messageListChars(providerMessages);
			if (!directCall) {
				opts.onProviderRequest?.({
					model: opts.model,
					systemPrompt: opts.systemPrompt,
					messages: providerMessages,
					tools: toolsForTurn,
					reasoningEffort: opts.reasoningEffort,
				});
			}
			const response = directCall
				? {
						kind: "response" as const,
						usage: totalUsage,
						contextTokens: lastInput,
						text: "",
						toolCalls: [directCall],
						stopReason: "tool_calls",
						endTurn: false,
						thinkingCapped: false,
						leadThinking: "",
						reasoning: "",
					}
				: yield* runProviderAttempt({
						provider: opts.provider, limits: providerLimits,
						request: {
							model: opts.model, systemPrompt: opts.systemPrompt, messages: providerMessages, tools: toolsForTurn,
							toolChoice: toolChoiceForTurn,
							maxTokens: guard.maxTokensForAttempt, reasoningEffort: opts.reasoningEffort, signal: opts.signal,
							cacheSessionId: opts.cacheSessionId,
						},
						usage: totalUsage, contextTokens: lastInput,
						steeringSignal: opts.steering?.signal(), deadline, maxMs: opts.maxMs,
						attempt: attemptMetadata, deferRecoverableErrors: true, emitLifecycle,
					});
			if (suppressTools && response.kind === "response" && response.toolCalls && response.toolCalls.length > 0) {
				response.toolCalls = [];
			}
			// Settle speculative async tools in input order before committing the next response.
			if (guard.asyncPending) {
				const settled = new Array<ToolResult>(guard.asyncPending.calls.length);
				for (const ref of guard.asyncPending.operations) settled[ref.index] = await operationManager.wait(ref.operationId);
				noteToolSampleMs(Date.now() - guard.asyncPending.startedAt);
				for (let index = 0; index < guard.asyncPending.calls.length; index++) {
					const call = guard.asyncPending.calls[index]!;
					const result = capToolResult(settled[index]!);
					messages.push({ type: "tool_result", toolCallId: call.id, toolName: call.name, ...result });
					yield { type: "tool_result", toolResult: { toolCallId: call.id, content: result.content, isError: result.isError, images: result.images } };
					const tick = maybeYieldToUi(guard);
					if (tick) await tick;
				}
				guard.completedToolCalls += settled.reduce((count, result) => count + (result.isError ? 0 : 1), 0);
				recovery.postToolBoundaryPending = settled.length > 0;
				if (deferredSteering?.length) {
					messages.push(...deferredSteering);
					for (const m of deferredSteering) {
						if (!persistedSteered.has(m)) yield { type: "context_message", contextMessage: m };
					}
				}
				deferredSteering = undefined;
				if (deferredSystems?.length) {
					messages.push(...deferredSystems);
					for (const m of deferredSystems) {
						yield { type: "context_message", contextMessage: m };
					}
				}
				deferredSystems = undefined;
				yield { type: "turn_done" };
				guard.asyncPending = undefined;
			}
			if (response.kind === "failure") {
				const decision = decideProviderFailureRecovery(recovery, response, {
					model: opts.model,
					deadline,
					signal: opts.signal,
				});
				if (decision.action === "retry") {
					if (!decision.consumeTurn) turn--;
					yield emitLifecycle("recovering", { reason: decision.reason, attempt: attemptMetadata });
					yield { type: "turn_done" };
					continue;
				}
				if (response.deferred && response.errorEvent) yield response.errorEvent;
				return;
			}
			if (response.kind === "steered") opts.steering?.acknowledge();
			resetRecoveryCountersOnResponse(recovery, { assistantText: response.text, endTurn: response.endTurn });
			Object.assign(totalUsage, response.usage);
			lastInput = response.contextTokens;
			if (response.contextTokens > 0) {
				lastMeasuredChars = sentChars;
			}
			const assistantText = response.text;
			const pendingCalls = response.toolCalls;
			const { stopReason, endTurn, thinkingCapped, leadThinking, leadThinkingSignature, truncatedByBudget, droppedToolCallNames, reasoning: postToolThinking } = response;
			if (assistantText.trim() !== "" || pendingCalls.length > 0) {
				guard.emptyStopProviderRecoveries = 0;
			}
			guard.forceToolFreeNextAttempt = false;

			for (const call of pendingCalls) {
				yield { type: "tool_call", toolCall: call };
				const tick = maybeYieldToUi(guard);
				if (tick) await tick;
			}

			if (assistantText.length > 0 || pendingCalls.length > 0) {
				messages.push({
					type: "assistant",
					content: assistantText,
					...(leadThinking ? { thinking: leadThinking } : {}),
					...(leadThinking && leadThinkingSignature
						? { thinkingSignature: leadThinkingSignature }
						: {}),
					toolCalls: pendingCalls.length > 0 ? pendingCalls : undefined,
				});
			}

			if (stopReason === "length" || stopReason === "max_tokens") {
				const preLengthMsgCount = messages.length;
				const cont = handleLengthContinuation({
					state: recovery,
					guard,
					assistantText,
					droppedToolCallNames,
					messages,
					totalUsage,
					attemptMetadata,
					emitLifecycle,
					trySteer,
				});
				for (const ev of cont.events) yield ev;
				if (cont.outcome === "continue") {
					yield { type: "turn_done" };
					for (const m of messages.slice(preLengthMsgCount)) {
						yield { type: "context_message", contextMessage: m };
					}
					continue;
				}
				return;
			}

			const { effectiveCalls, allNoop, turnSignature } = turnToolSignature(pendingCalls);
			const pollingOnly = effectiveCalls.length > 0 && effectiveCalls.every((call) => call.name === "BashOutput");
			const allNonBlockingBashPolls = pollingOnly && effectiveCalls.every(isNonBlockingBashPollCall);
			if (pendingCalls.length > 0) {
				deferredSteering = [];
				guard.continuationTexts = [];
				yield emitLifecycle("tool_running", { attempt: attemptMetadata });
				const interactiveDoomThreshold =
					opts.doomLoopPolicy === "recover" && !process.env.SVELKA_DOOM_LOOP_THRESHOLD
						? 6
						: undefined;
				const preGuard = evaluatePreToolGuards({
					tracker: stallTracker,
					guard,
					pendingCalls,
					effectiveCalls,
					allNoop,
					turnSignature,
					pollingOnly,
					allNonBlockingBashPolls,
					assistantText,
					effectiveSilentThreshold,
					doomThreshold: interactiveDoomThreshold,
					doomLoopPolicy: opts.doomLoopPolicy,
					trySteer,
				});
				skipToolReason = preGuard.skipToolReason;
				stopAfterTools = preGuard.stopAfterTools;
			}

			if (pendingCalls.length === 0) {
				guard.recentTurnSignatures = [];
				guard.lastPollSignature = "";
				guard.lastPollResultFingerprint = "";
				guard.identicalPollStreak = 0;
				guard.pollWarned = false;
				const next = yield* finalizeTurn({
					opts, messages, deadline, totalUsage, lastInput, guard, MAX_EMPTY_STOP_PROVIDER_RECOVERIES: recovery.maxEmptyStopRecoveries, effectiveEmptyLimit,
					deferredSteering, trySteer, emitLifecycle, attemptMetadata, assistantText, endTurn, truncatedByBudget,
					postToolThinking, thinkingCapped, stopReason,
				});
				if (next === "continue") continue;
				return;
			}

			const guardedOpts = wrapMalformedToolGuard(opts);
			const toolDeadline = createToolDeadlineSignal(deadline, opts.signal);
			if (toolDeadline.expiredBeforeStart) {
				yield {
					type: "error",
					error: `time limit (${opts.maxMs}ms) exceeded`,
					usage: totalUsage,
					messages: [...messages],
				};
				return;
			}
			let turnResults: ToolResult[] | "continue";
			try {
				turnResults = yield* executeToolTurn({
					pendingCalls,
					opts: toolDeadline.signal === opts.signal ? guardedOpts : { ...guardedOpts, signal: toolDeadline.signal },
					operationManager,
					skipToolReason,
					resolveGraceMs,
					noteToolSampleMs,
					guard,
				});
			} finally {
				toolDeadline.cleanup();
			}
			if (toolDeadline.timedOut()) {
				if (turnResults !== "continue") {
					for (let k = 0; k < pendingCalls.length; k++) {
						const call = pendingCalls[k];
						if (turnResults[k]) {
							messages.push({ type: "tool_result", toolCallId: call.id, toolName: call.name, ...capToolResult(turnResults[k]) });
						}
					}
				}
				yield {
					type: "error",
					error: `time limit (${opts.maxMs}ms) exceeded`,
					usage: totalUsage,
					messages: [...messages],
				};
				return;
			}
			if (turnResults === "continue") continue;

			const postGuard = evaluatePostToolGuards({
				tracker: stallTracker,
				guard,
				turn,
				pendingCalls,
				turnResults,
				turnSignature,
				pollingOnly,
				allNonBlockingBashPolls,
				skipToolReason,
				stopAfterTools,
				doomLoopPolicy: opts.doomLoopPolicy,
				executionPolicy: opts.executionPolicy,
				trySteer,
			});
			skipToolReason = postGuard.skipToolReason;
			stopAfterTools = postGuard.stopAfterTools;

			for (let k = 0; k < pendingCalls.length; k++) {
					const call = pendingCalls[k]!;
					messages.push({ type: "tool_result", toolCallId: call.id, toolName: call.name, ...capToolResult(turnResults[k]!) });
			}
			if (deferredSteering?.length) {
				messages.push(...deferredSteering);
				for (const m of deferredSteering) {
					if (!persistedSteered.has(m)) yield { type: "context_message", contextMessage: m };
				}
			}
			deferredSteering = undefined;
			if (deferredSystems?.length) {
				messages.push(...deferredSystems);
				for (const m of deferredSystems) {
					yield { type: "context_message", contextMessage: m };
				}
			}
			deferredSystems = undefined;
			const succeededThisTurn = turnResults.reduce(
				(count, result) => count + (result.isError ? 0 : 1),
				0,
			);
			guard.completedToolCalls += succeededThisTurn;
			if (succeededThisTurn > 0) {
				steerLeft = steerBudgetOverride() ?? steerProfile.budget;
				guard.stopHookActive = false;
				guard.repeatedStopHookBlocks = 0;
			}
			recovery.postToolBoundaryPending = turnResults.length > 0;

			yield { type: "turn_done" };
			for (const steeredEv of pullPendingBoundaries(false)) {
				yield steeredEv;
			}
			if (stopAfterTools) {
				if (opts.doomLoopPolicy === "recover") {
					guard.forceToolFreeNextAttempt = true;
					guard.doomWarned = false;
					guard.identicalTurnStreak = 0;
					guard.lastTurnSignature = "";
					guard.recentTurnSignatures = [];
					stallTracker.causalCycleCount = 0;
					stallTracker.semanticStallCount = 0;
					stallTracker.distinctIntentsSinceDoomWarn.clear();
					stallTracker.redundantBashPollSkips = 0;
					stallTracker.inspectionStreak = 0;
					stallTracker.inspectionWarned = false;
					guard.identicalPollStreak = 0;
					guard.pollWarned = false;
					const doomNotice: ConversationMessage = {
						type: "system",
						content: `[system] ${skipToolReason ?? "Repeated tool loop paused."} Tools are paused for this turn: report what you completed, state any blocker clearly, and give your direct answer in plain text.`,
					};
					messages.push(doomNotice);
					yield { type: "context_message", contextMessage: doomNotice };
					turnSpan.end();
					incrementCounter("agent.turns", 1);
					incrementCounter("agent.toolCalls", pendingCalls.length);
					continue;
				}
				yield { type: "error", error: skipToolReason, usage: totalUsage, messages: [...messages] };
				return;
			}

			turnSpan.end();
			incrementCounter("agent.turns", 1);
			incrementCounter("agent.toolCalls", pendingCalls.length);

			if (opts.signal?.aborted) return;

			const extension = computeAdaptiveTurnExtension({
				isAdaptiveTurnsEnabled,
				turn,
				currentMaxTurns,
				adaptiveTurnsCap,
				guard,
				semanticProgressHistory: stallTracker.semanticProgressHistory,
			});
			if (extension > 0) {
				currentMaxTurns += extension;
				incrementCounter("agent.adaptiveTurnsExtended", extension);
				yield emitLifecycle("continuing", {
					reason: `adaptive_turns_extended:+${extension}`,
				});
			}
		}

		yield emitLifecycle("failed", { terminal: true, reason: "max_turns_exceeded" });
		yield {
			type: "error",
			error: Number.isFinite(currentMaxTurns)
				? `max turns (${currentMaxTurns}) exceeded`
				: "agent loop ended without a stop reason",
			usage: totalUsage,
			messages: [...messages],
		};
	} finally {
		runSpan.end();
	}
}
