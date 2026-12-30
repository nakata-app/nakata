// Svelka query orchestrator, the layer that wraps runAgent.
// Decorates inputs (retry, compaction, permission gating, session persistence)
// and re-yields every EngineEvent unchanged. NEVER calls provider.complete
// directly; runAgent is the only loop.

import { ActMirror } from "../act/index.ts";
import { nakataEnv } from "../compat/nakata-env.ts";
import { isEnvTruthy } from "../utils/env.ts";
import type { CheckpointRunner } from "../advisor/checkpoint-runner.ts";
import { createAdvisorCompletionGate } from "../advisor/completion-gate.ts";
import { composeCompletionGates } from "../advisor/gate-compose.ts";
import { initCostTracker } from "../cost-router/index.ts";
import type { HookManager } from "../hooks/manager.ts";
import type { UserTurnAuthority } from "../instruction-compiler/types.ts";
import { getModeOverride } from "../permission/mode.ts";
import { notifyCompaction } from "../provider/cache-guard.ts";
import { smallFastModel } from "../provider/index.ts";
import type { LLMProvider } from "../provider/provider.ts";
import { foldVisionFallback } from "../provider/vision.ts";
import { appendMessage, rewriteSession } from "../session/store.ts";
import {
	loadPreviousSummary,
	savePreviousSummary,
} from "../session/summary.ts";
import type { SessionHandle } from "../session/types.ts";
import { loadContextTokens, loadUsage } from "../session/usage.ts";
import {
	cancelSessionSwarms,
	drainSwarmNotifications,
	waitForSwarmNotifications,
} from "../swarm/runtime.ts";
import { renderPlanForTurn } from "../tools/todo-write.ts";
import type {
	ConversationMessage,
	ToolCall,
	ToolDefinition,
} from "../types/core.ts";
import { StreamingText } from "../utils/streaming-text.ts";
import { resolveCompactionThreshold, shouldCompact } from "./compaction.ts";
import { compactAnchored } from "./compaction-enhanced.ts";
import {
	learnedContextWindow,
	SUMMARIZE_AT_WINDOW_FRACTION,
} from "./context-window.ts";
import type {
	EngineEvent,
	ToolExecutor,
	ToolRunner,
} from "./engine.ts";
import { runAgent } from "./engine.ts";
import { readGitDiffStat } from "./git-diff-stat.ts";
export { readGitDiffStat } from "./git-diff-stat.ts";
import { LocalToolOperationManager, type ToolOperationUpdate } from "./operation-runtime.ts";
import { guardableSystemPrompt, StreamGuard } from "./output-guard.ts";
import { composeStopOutcome, pendingWorkReason } from "./pending-work-stop.ts";
import {
	enrichQueryContext,
	findLastUserMessage,
} from "./query-context-enrichment.ts";
import { createQueryEpisodeLifecycle } from "./query-episode-lifecycle.ts";
import { handleQueryDone, handleQueryError, type QueryTurnState } from "./query-finalize.ts";
import { createQueryStreamGuard } from "./query-narration-guard.ts";
import { precompactMessages } from "./query-precompact.ts";
import { RouteHistory } from "../cost-router/adaptive.ts";
import { autoRouteModel } from "./query-routing.ts";
import { withRetry } from "./retry.ts";
import {
	createExecutionGuardCompletionGate,
	ExecutionGuardSession,
	resolveExecutionGuardBinary,
	sanitizeUntrustedModelOutput,
	type ExecutionGuardOptions,
} from "./execution-guard.ts";
import { buildGatedToolRunner, type ToolRunnerPermission } from "./tool-runner.ts";
import {
	createTaskRuleArchive,
	loadTaskRuleArchive,
	saveTaskRuleArchive,
	syncTaskRuleArchive,
} from "./task-intent.ts";
import { normalizeToolInputByDefinitions } from "../tools/coerce-input.ts";
import { createProviderAutoModeClassifier } from "../permission/auto-mode-llm.ts";
import { userRequestText } from "./user-request.ts";
import {
	trackVerificationRunner,
	type VerificationScope,
} from "./verification-receipts.ts";
import { loadTaskState, saveWorkState } from "./workstate.ts";

/**
 * Compact a session's prior history and PERSIST the compacted form to disk when it
 * exceeds the token threshold, so a headless --continue/--resume reload sees the
 * bounded history instead of an ever-growing JSONL (runQuery's own compaction is
 * in-memory only, the on-disk file would grow without bound). Mirrors the TUI's
 * per-turn compact+rewrite (Fire-36).
 *
 * Returns the messages to feed the next turn and whether it compacted, so the caller
 * can disable runQuery's in-memory compaction and avoid a second summary call. On any
 * failure (e.g. provider error / no balance) it returns the input unchanged with
 * compacted=false, the full history is still usable, nothing is lost.
 */
export async function compactAndPersist(
	prior: ConversationMessage[],
	provider: LLMProvider,
	model: string,
	handle: { path: string; id?: string },
	opts?: { thresholdTokens?: number; signal?: AbortSignal; cwd?: string; hooks?: HookManager },
): Promise<{ messages: ConversationMessage[]; compacted: boolean }> {
	// Use the session's REAL persisted context-token count (last turn's provider input
	// tokens) when available, so resuming a session compacts on the true size, not the
	// over-counting char estimate. Falls back to the estimate inside shouldCompact when
	// no turn has reported usage yet (actualTokens === 0).
	opts?.signal?.throwIfAborted();
	const actualTokens = opts?.cwd && handle.id ? loadUsage(opts.cwd, handle.id).context : loadContextTokens(handle.path);
	if (
		prior.length === 0 ||
		!shouldCompact(prior, {
			thresholdTokens: opts?.thresholdTokens,
			model,
			actualTokens,
		})
	) {
		return { messages: prior, compacted: false };
	}
	try {
		const hook = await opts?.hooks?.run("PreCompact", { trigger: "auto" });
		// Try anchored summary first (preserves previous context)
		const workState = opts?.cwd ? loadTaskState(opts.cwd, handle.id) : undefined;
		const prevSummary = loadPreviousSummary(handle.path);
		const persistedRules = opts?.cwd && handle.id
			? syncTaskRuleArchive(prior, { cwd: opts.cwd, sessionId: handle.id }).snapshot()
			: undefined;
		const {
			messages: compacted,
			summary,
			workStateUpdate,
		} = await compactAnchored(
			prior,
			provider,
			// Summarization is mechanical; route it to the small/fast model when
			// one is configured (SVELKA_SMALL_FAST_MODEL) instead of the main brain.
			smallFastModel(model),
			{
				signal: opts?.signal,
				preserveFirstUserMessage: true,
				customInstructions: hook?.additionalContext,
				previousSummary: prevSummary,
				workState,
				taskRules: persistedRules,
			},
		);
		opts?.signal?.throwIfAborted();
		rewriteSession(handle, compacted);
		if (summary) savePreviousSummary(handle.path, summary);
		if (workStateUpdate && opts?.cwd) {
			try {
				saveWorkState(opts.cwd, workStateUpdate, handle.id);
			} catch {
				/* best-effort; the compacted session is already rewritten */
			}
		}
		// Compaction shrinks the cached prefix on purpose; tell the cache guard
		// so the next call's cache_read drop is not flagged as a break.
		notifyCompaction(model);
		return { messages: compacted, compacted: true };
	} catch (err) {
		opts?.signal?.throwIfAborted();
		if (process.env.SVELKA_DEBUG) {
			console.error("[compaction] failed; continuing uncompacted:", err);
		}
		return { messages: prior, compacted: false };
	}
}

// ── Public interface ─────────────────────────────────────────────────────────

export interface QueryOptions {
	// Required: provider + model config
	provider: LLMProvider;
	model: string;
	systemPrompt: string;
	maxTokens: number;
	/** Static list or per-turn getter (EnableMcp mid-run). */
	tools: ToolDefinition[] | (() => ToolDefinition[]);
	/**
	 * When true, tool-suppressed passes retain the full tool schema and pass toolChoice: "none"
	 * to prevent KV cache prefix breakages. Defaults to true.
	 */
	prefixStableTools?: boolean;
	executeTool: ToolExecutor;
	/** Trusted input supplied by the host for this turn, when it is not a user prompt. */
	persistInputMessage?: ConversationMessage;
	messages: ConversationMessage[];
	/** Host-owned verifier capability; never supplied by model tool JSON. */
	verificationScope?: VerificationScope;

	// Optional: permission gating
	permission?: ToolRunnerPermission;

	/**
	 * Map a tool name to whether it is safe to execute CONCURRENTLY with other
	 * concurrency-safe tools in the same turn (typically
	 * `(name) => registry.get(name)?.concurrencySafe ?? false`). When provided,
	 * the engine overlaps the execution of these tools (gate stays serial, output
	 * stays in input order). Absent → every tool runs serially, as before.
	 */
	toolIsConcurrencySafe?: (toolName: string) => boolean;

	// Optional: session persistence
	session?: {
		/** Created by createSession(cwd). */
		handle: SessionHandle;
		/** The working directory (used only if needed for future queries). */
		cwd: string;
	};

	/** Optional host hook for detached persistence that must settle before a
	 * short-lived host (notably headless) exits. Interactive hosts may omit it. */
	trackBackgroundTask?: (task: Promise<unknown>) => void;

	// Optional: compaction
	compact?: {
		/** Whether to run compaction before calling runAgent. Default: false. */
		enabled?: boolean;
		/** Token threshold that triggers Tier-1 summary compaction. Default: 100 000. */
		thresholdTokens?: number;
		/** Number of recent messages to keep verbatim after compaction. Default: 6. */
		keepRecent?: number;
		/** The provider's REAL input-token count from the previous turn (the engine's
		 *  contextTokens). When set, the compaction trigger uses it instead of the
		 *  char-based estimate, which over-counts and compacts too early. */
		knownContextTokens?: number;
		/**
		 * Whether to allow mid-run working set summarization in the engine loop during
		 * long single runs when context exceeds resolveCompactionThreshold(). Default: true when compact is present.
		 */
		intraRun?: boolean;
		/**
		 * True when initial `messages` is only a bounded tail window of a larger session
		 * on disk, so intra-run compaction must remain in-memory instead of rewriting disk.
		 */
		priorCapped?: boolean;
	};

	// Optional: retry
	retry?: {
		maxRetries?: number;
	};

	// Optional: lifecycle hooks. When present, the orchestrator fires
	// PreToolUse/PostToolUse (per call, in the gated executor), PreCompact
	// (before summary compaction) and Stop (when the agent finishes). The engine
	// (runAgent) is never touched, hooks live entirely in this orchestrator layer.
	hooks?: HookManager;

	// Optional: per-turn reasoning effort override (overrides provider config baseline).
	reasoningEffort?: "low" | "medium" | "high" | "xhigh" | "max" | "ultracode";

	// Optional: loop control
	maxTurns?: number;
	doomLoopPolicy?: "stop" | "recover";
	turnBudgetPolicy?: "stop" | "finalize";
	/** Total estimated context budget; checked before every engine request. */
	maxContextTokens?: number;
	/** Wall-clock budget (ms) for the loop (Auto Mode Timer); forwarded to runAgent. */
	maxMs?: number;
	signal?: AbortSignal;
	/** Soft steering: forwarded to runAgent. Returns (and clears) any user messages
	 *  queued mid-run so they fold into the conversation without aborting the turn. */
	drainPendingUserMessages?: () => string[];
	drainPendingSystemMessages?: () => string[];
	/** Provider-only preemption used to make queued steering visible promptly. */
	steering?: {
		signal: () => AbortSignal;
		acknowledge: () => void;
	};
	/** Shadow Universe auto-capture: called after every tool execution (fire-and-forget).
	 *  High-stake tool calls spawn sandboxed counterfactual explorations in background. */
	shadowCapture?: (call: ToolCall) => void;
	/**
	 * Inject synthesized regret-ledger priors into high-stake tool results so the
	 * model sees prior counterfactual edges on the next reasoning step. Async;
	 * empty string = no-op. Wired from TUI/headless when shadow is enabled.
	 */
	shadowPriors?: (call: ToolCall) => Promise<string>;
	/** Autonomous local preference learning. Enabled when a persisted session exists. */
	corrections?: {
		enabled?: boolean;
		/** Original user text; generated task context must never become evidence. */
		userMessage?: string;
		home?: string;
		limit?: number;
		onDiagnostic?: (message: string) => void;
		onNotice?: (message: string) => void;
	};
	/**
	 * When true (and opts.session is set), runQuery calls pickCheapestAdequate
	 * at the start to route to a cheaper model on the same provider wire.
	 * Default: false.
	 */
	autoRoute?: boolean;
	/** Pin an explicit/persisted user model selection against automatic cost routing. */
	modelPinned?: boolean;
	/** Local evidence harness. Opt-in: normal turns must not pay its observer/disk cost. */
	evolution?: {
		enabled?: boolean;
		home?: string;
		cwd?: string;
		sessionId?: string;
		maxCorrectiveRetries?: number;
	};
	/**
	 * Advisor Bridge final-audit gate. Opt-in and DISABLED by default: when absent
	 * or `enabled` is false, the completion path is byte-for-byte unchanged. When
	 * present + enabled, the advisor final audit is composed onto the canonical
	 * completionGate so the worker cannot complete without an advisor CONTINUE.
	 */
	advisor?: {
		enabled?: boolean;
		runner: CheckpointRunner;
		goal: string;
		taskId: string;
		maxCorrectiveRetries?: number;
		collectCheckpointFields?: () => {
			workerSummary?: string;
			changedFiles?: string[];
			tests?: { passed?: number; failed?: number; summary?: string };
		};
	};
	/**
	 * B2: Retrieval-based localization before editing (Agentless, arXiv 2407.01489).
	 * Narrows candidate files from task context before exploration.
	 * Default: off unless SVELKA_LOCALIZATION=1 / NAKATA_LOCALIZATION=1 or explicitly enabled.
	 */
	localization?: boolean | {
		limit?: number;
		inspectSymbols?: boolean;
	};
	/**
	 * B1: Opt-in engine-side verification gate (Reflexion, arXiv 2303.11366).
	 * Independent cross-model audit before completing.
	 */
	verifyGate?: boolean;
	verifierModel?: string;
	verifyGateStrict?: boolean;
	verifyGateMaxRetries?: number;
	/**
	 * Adaptive turn budget policy (arXiv 2506.12928 / HARNESS_VALUE_PLAN).
	 * If the agent is actively productive without semantic stalls as it nears maxTurns,
	 * it receives bounded extensions up to adaptiveMaxTurns.
	 */
	adaptiveTurns?: boolean;
	adaptiveMaxTurns?: number;
	/**
	 * Model-class adaptive tool surface & plan injection (HARNESS_VALUE_PLAN Item 5).
	 * Constrains compact models to structured coding tools and injects disciplined plan steps.
	 * Default: off unless SVELKA_ADAPTIVE_SURFACE=1 / NAKATA_ADAPTIVE_SURFACE=1 or explicitly enabled.
	 */
	adaptiveSurface?: boolean | {
		compactTools?: string[];
		planGuidance?: boolean;
	};
	/** Resolved user-turn execution authority from the instruction compiler.
	 *  When authority === "NONE", autonomous task context/strategy prompts are withheld. */
	turnAuthority?: UserTurnAuthority;
	/** Stable conversation/session identifier for provider sticky KV caching. */
	cacheSessionId?: string;
	/** Known real prompt token count from the preceding turn in this session. */
	initialContextTokens?: number;
	/** Message character weight corresponding to initialContextTokens. */
	initialContextChars?: number;
	/** Observer invoked with exact wire-ready provider request payload before dispatch. */
	onProviderRequest?: (snapshot: {
		model: string;
		systemPrompt: string;
		messages: ConversationMessage[];
		tools: ToolDefinition[];
		reasoningEffort?: "low" | "medium" | "high" | "xhigh" | "max" | "ultracode";
	}) => void;
	/** Dynamic per-workspace # Environment section placed into Turn-1 [dynamic task context]
	 *  so messages[0] (system) stays 100% static for cross-session KV caching. */
	environmentSection?: string;
	/** Override the engine's silent-tool narration threshold (0 disables mid-turn prose nudges). */
	silentToolThreshold?: number;
	/** Out-of-process Rust Execution Guard & Evidence Verification Engine config. */
	executionGuard?: boolean | ExecutionGuardOptions;
}

export function isEvolutionEnabled(
	evolution: QueryOptions["evolution"],
): boolean {
	// Default-ON: model self-improvement (verified-skill learning)
	// is the desired behavior for normal turns. Opt out explicitly with
	// evolution.enabled=false or SVELKA_EVOLUTION=off.
	if (process.env.SVELKA_EVOLUTION === "off") return false;
	if (evolution === undefined) return true;
	return evolution.enabled !== false;
}

let guardNoticeEmitted = false;

export function shouldEmitGuardUnavailableNotice(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return env.NAKATA_QUIET !== "1" && env.NAKATA_TUI_ACTIVE !== "1";
}

/** One line on stderr the first time a turn runs without an installed guard binary. */
function guardUnavailableNotice(): void {
	if (guardNoticeEmitted || !shouldEmitGuardUnavailableNotice()) return;
	guardNoticeEmitted = true;
	process.stderr.write(
		"[guard] execution guard binary not installed; running without it (set NAKATA_EXECUTION_GUARD_BIN, build guard/, or NAKATA_REQUIRE_EXECUTION_GUARD=1 to fail closed)\n",
	);
}

// ── runQuery ─────────────────────────────────────────────────────────────────

/**
 * Orchestrates a single agent query:
 *   1. Pre-process: optionally compact the message history.
 *   2. Provider: optionally wrap with retry logic.
 *   3. ToolExecutor: gate every tool call through the permission engine.
 *   4. Session: persist the last user message up-front, then persist each
 *      assistant turn and tool results as they arrive.
 *   5. Run: yield* runAgent, the ONLY engine loop.
 */
export async function* runQuery(
	opts: QueryOptions,
): AsyncGenerator<EngineEvent> {
	opts.signal?.throwIfAborted();
	const originalUserText =
		typeof opts.corrections?.userMessage === "string"
			? opts.corrections.userMessage
			: undefined;
	const lastUserForGoal = findLastUserMessage(opts.messages);
	if (process.env.SVELKA_DEBUG_RENDERLOOP === "1") {
		const fs = await import("node:fs");
		fs.appendFileSync("/tmp/nakata-spin.log", `${Date.now()} runQuery.enter\n`);
	}
	// ── Step 0: cost tracker + auto model routing ──────────────────────────────
	if (opts.session) {
		initCostTracker(opts.session.cwd, opts.session.handle.id);
	}
	let recordRoute = autoRouteModel(opts, opts.autoRoute && process.env.NAKATA_ADAPTIVE_ROUTER === "1" ? new RouteHistory() : undefined);

	// ── Step 0b: Cyrene task-rule archive (captures pre-compaction & prior resumed rules) ──
	const persistedRuleBaseline = opts.session
		? loadTaskRuleArchive(opts.session.cwd, opts.session.handle.id, opts.evolution?.home)
		: undefined;
	const ruleArchive = createTaskRuleArchive(persistedRuleBaseline);
	ruleArchive.applyMessages(opts.messages);
	if (opts.session) {
		const snap = ruleArchive.snapshot();
		if (snap.blockedPaths.length > 0 || snap.blockedActions.length > 0 || persistedRuleBaseline !== undefined) {
			saveTaskRuleArchive(opts.session.cwd, opts.session.handle.id, snap, opts.evolution?.home);
		}
	}

	// ── Step 1: pre-process (compaction) ───────────────────────────────────────
	let messages: ConversationMessage[] = opts.messages;

	const learnedWindow = learnedContextWindow(opts.model);
	const precompacted = await precompactMessages(
		learnedWindow === undefined || !opts.compact
			? opts
			: {
				...opts,
				compact: {
					...opts.compact,
					thresholdTokens: Math.min(
						opts.compact.thresholdTokens ??
							resolveCompactionThreshold({
								model: opts.model,
								modelWindow: learnedWindow,
							}),
						Math.floor(learnedWindow * SUMMARIZE_AT_WINDOW_FRACTION),
					),
				},
			},
		messages,
	);
	if (!precompacted.ok) {
		yield { type: "error", error: precompacted.error, messages: opts.messages };
		return;
	}
	messages = precompacted.messages;

	// ── Step 1b: vision fallback ───────────────────────────────────────────────
	//
	// If the active model is text-only and the latest user turn carries images,
	// fold a vision-model caption into the text so the image is not silently
	// dropped/rejected by the provider. No-op (same array) for vision-capable
	// models or image-free turns, so the common path pays only a capability check.
	// Done before persist (Step 4) so the saved transcript matches what is sent.
	messages = await foldVisionFallback(messages, opts.model, undefined, { signal: opts.signal });
	opts.signal?.throwIfAborted();

	// ── Step 2: provider (retry decorator) ─────────────────────────────────────
	const provider: LLMProvider = opts.retry
		? withRetry(opts.provider, { maxRetries: opts.retry.maxRetries })
		: opts.provider;

	// ── Step 3: two-phase tool runner (serial gate + parallel-capable exec) ─────
	// Out-of-process Go Execution Guard session over long-lived stdin/stdout JSON-RPC 2.0 (No Evidence = No Completion).
	const guardConfig =
		opts.executionGuard && typeof opts.executionGuard === "object" ? opts.executionGuard : undefined;
	const guardWorkspace =
		opts.evolution?.cwd ??
		opts.session?.cwd ??
		opts.permission?.ctx.cwd ??
		(guardConfig ? process.cwd() : undefined);
	// Fail-closed is a promise to callers that asked for the guard. Callers that asked
	// for nothing (plain `nakata -p`, source checkouts) keep working without the binary.
	const guardRequired =
		opts.executionGuard === true ||
		guardConfig !== undefined ||
		process.env.NAKATA_REQUIRE_EXECUTION_GUARD === "1" ||
		process.env.NAKATA_EXECUTION_GUARD === "1";
	// Lean mode (--lean / SVELKA_LEAN=1) optimizes micro-tasks for latency and skips
	// speculative Go guard subprocess startup + per-tool RPC unless explicitly opted in.
	const guardDisabled =
		opts.executionGuard === false ||
		(!guardRequired && isEnvTruthy(nakataEnv("LEAN")));
	const guardBinary = guardDisabled
		? null
		: resolveExecutionGuardBinary(guardConfig?.binaryPath);
	let guardSession: ExecutionGuardSession | null = null;
	let guardStartPromise: Promise<ExecutionGuardSession> | null = null;
	if (!guardDisabled && guardWorkspace && guardWorkspace !== process.env.HOME) {
		if (!guardBinary && guardRequired) {
			yield {
				type: "error",
				outcome: "FAILED",
				error: "Execution Guard binary not found (fail-closed).",
				messages: opts.messages,
			};
			return;
		}
		if (!guardBinary) guardUnavailableNotice();
	}
	if (guardBinary && guardWorkspace && guardWorkspace !== process.env.HOME) {
		const goalText =
			lastUserForGoal?.type === "user" && typeof lastUserForGoal.content === "string"
				? userRequestText(lastUserForGoal.content)
				: "";
		guardStartPromise = ExecutionGuardSession.start({
			binaryPath: guardBinary,
			workspaceRoot: guardWorkspace,
			guardHome: guardConfig?.guardHome,
			goal: goalText,
			policy: guardConfig?.policy,
			enforce: guardConfig?.enforce,
		});
	}

	// ── Step 4a (pre-run): input guard, memory, corrections, strategy & dynamic tail ──
	// Overlap Go Execution Guard subprocess startup + initial snapshot with context enrichment
	// and git baseline inspection so turn-1 latency pays max(guard, enrich) instead of sum.
	const evolutionEnabled = isEvolutionEnabled(opts.evolution);
	const enrichPromise = enrichQueryContext(opts, messages, originalUserText, evolutionEnabled);
	const gitBaselinePromise = opts.session ? readGitDiffStat(opts.session.cwd) : Promise.resolve(null);

	const [guardOutcome, enrichOutcome, gitOutcome] = await Promise.allSettled([
		guardStartPromise ?? Promise.resolve(null),
		enrichPromise,
		gitBaselinePromise,
	]);
	if (guardOutcome.status === "fulfilled" && guardOutcome.value) {
		guardSession = guardOutcome.value;
	}
	if (guardOutcome.status === "rejected") {
		await guardSession?.dispose();
		yield {
			type: "error",
			outcome: "FAILED",
			error: `Execution Guard initialization failed (fail-closed): ${guardOutcome.reason instanceof Error ? guardOutcome.reason.message : String(guardOutcome.reason)}`,
			messages: opts.messages,
		};
		return;
	}
	if (enrichOutcome.status === "rejected") {
		await guardSession?.dispose();
		throw enrichOutcome.reason;
	}
	const enriched = enrichOutcome.value;
	const gitBaseline: string | null = gitOutcome.status === "fulfilled" ? gitOutcome.value : null;

	// Always use the runner: even without permission/hooks it enforces tool-output
	// trust boundaries and secret redaction before results return to the model.
	const turnUserGoal =
		lastUserForGoal?.type === "user" && typeof lastUserForGoal.content === "string"
			? userRequestText(lastUserForGoal.content)
			: "";
	const effectivePermission = opts.permission
		? {
				...opts.permission,
				userGoal: opts.permission.userGoal ?? turnUserGoal,
				autoModeClassifier:
					opts.permission.autoModeClassifier ??
					createProviderAutoModeClassifier({
						provider: opts.provider,
						model:
							opts.permission.config.autoApprove?.classifierModel ??
							process.env.SVELKA_AUTO_MODE_CLASSIFIER_MODEL ??
							smallFastModel(opts.model),
						timeoutMs: opts.permission.config.autoApprove?.classifierTimeoutMs,
						signal: opts.signal,
					}),
			}
		: undefined;
	const baseToolRunner: ToolRunner = {
		...buildGatedToolRunner(
			async (call) => {
				const result = await opts.executeTool(call);
				if (!result.images?.length) return result;
				const visualMessage: ConversationMessage = {
					type: "tool_result",
					toolCallId: call.id,
					toolName: call.name,
					content: result.content,
					images: result.images,
				};
				const folded = await foldVisionFallback([visualMessage], opts.model, undefined, {
					signal: opts.signal,
				});
				const visualResult = folded[0];
				return visualResult?.type === "tool_result"
					? { ...result, content: visualResult.content, images: visualResult.images }
					: result;
			},
			effectivePermission,
			opts.hooks,
			opts.shadowCapture,
			opts.shadowPriors,
			opts.model,
			opts.provider.type,
			guardSession ?? undefined,
			{
				normalizeInput: (name, input) => normalizeToolInputByDefinitions(opts.tools, name, input),
				getTaskRules: () => ruleArchive.snapshot(),
			},
		),
		isConcurrencySafe: opts.toolIsConcurrencySafe ?? (() => false),
	};
	const executionRunner: ToolRunner = opts.verificationScope
		? trackVerificationRunner(opts.verificationScope, baseToolRunner)
		: baseToolRunner;

	messages = enriched.messages;
	const {
		effectiveSystemPrompt,
		injection,
		retrievedMemoryIdsForFeedback,
		renderedCorrectionContext,
		learningHome,
		taskContext,
		learningReceipt,
		strategyRecommendation,
		adaptivePolicy,
		executionTools,
	} = enriched;

	// ── Step 4b (pre-run): persist the last user message ───────────────────────
	// Keep the on-disk record byte-identical to what the engine sends to preserve
	// the KV-cache prefix across multi-turn session reloads.
	if (opts.session) {
		const activeTail = messages[messages.length - 1];
		const inputMessage =
			opts.persistInputMessage ?? (activeTail?.type === "user" ? activeTail : undefined);
		if (inputMessage) {
			appendMessage(opts.session.handle, inputMessage);
		}
	}

	// ── Step 5: run the engine, observe and persist the output stream ──────────
	const accumulatedText = new StreamingText();
	const accumulatedThinking = new StreamingText();
	const guardedPrompt = guardableSystemPrompt(effectiveSystemPrompt);
	const turn: QueryTurnState = {
		streamGuard: new StreamGuard(guardedPrompt),
		assistantPersistedThisTurn: false,
		completedAssistantTextForMemory: "",
	};
	const pendingToolCalls: ToolCall[] = [];
	const streamGuard = createQueryStreamGuard({
		guardedPrompt,
		renderedCorrectionContext,
		turn,
		accumulatedText,
	});
	const {
		guardPersisted,
		guardError,
		guardValue,
		drainGreetingFilter,
	} = streamGuard;
	const guardedToolCalls = (): ToolCall[] => streamGuard.guardedToolCalls(pendingToolCalls);
	const persistAssistantTurnIfNeeded = (requireTextOrToolCalls = false): void => {
		if (!opts.session || turn.assistantPersistedThisTurn) return;
		const hasTools = pendingToolCalls.length > 0;
		if (requireTextOrToolCalls ? accumulatedText.length === 0 && !hasTools : !hasTools) return;
		appendMessage(opts.session.handle, {
			type: "assistant",
			content: guardPersisted(accumulatedText.value()),
			toolCalls: hasTools ? guardedToolCalls() : undefined,
			thinking:
				accumulatedThinking.length > 0 ? guardPersisted(accumulatedThinking.value()) : undefined,
			activity: streamGuard.persistedActivitySegments(),
		});
		turn.assistantPersistedThisTurn = true;
	};

	const turnStart = performance.now();

	if (process.env.SVELKA_DEBUG_PROMPT_FILE) {
		try {
			const { writeFileSync } = await import("node:fs");
			writeFileSync(
				process.env.SVELKA_DEBUG_PROMPT_FILE,
				`${effectiveSystemPrompt}\n\n===MESSAGES===\n${JSON.stringify(messages.slice(-2), null, 1)}`,
			);
		} catch {
			/* debug only */
		}
	}

	const executionGuardGate = guardSession
		? createExecutionGuardCompletionGate(guardSession, guardConfig?.policy?.max_retries)
		: undefined;
	const completionGate = opts.advisor?.enabled
		? composeCompletionGates(
				executionGuardGate,
				createAdvisorCompletionGate({
					runner: opts.advisor.runner,
					goal: opts.advisor.goal,
					taskId: opts.advisor.taskId,
					maxCorrectiveRetries: opts.advisor.maxCorrectiveRetries,
					collectCheckpointFields: opts.advisor.collectCheckpointFields,
				}),
			)
		: executionGuardGate;

	const episodeLifecycle = createQueryEpisodeLifecycle({
		opts,
		provider,
		effectiveSystemPrompt,
		messages,
		evolutionEnabled,
		learningHome,
		taskContext,
		strategy: strategyRecommendation?.strategy,
		learningReceipt,
	});
	const { observer: evolutionObserver, executionProvider, finishEpisode } = episodeLifecycle;
	let terminalEventSeen = false;
	// M2 Act mirror (write-side only, DARK): one durable Act per real query with a
	// session. Passive observer of execution — it NEVER decides continuation or
	// completion (that authority stays with the engine/completion-gate). Best-effort:
	// any ActStore failure disables the mirror and can never alter query semantics.
	// No-session/ephemeral queries get no Act (backward compatible).
	const actMirror = opts.session
		? new ActMirror({
				cwd: opts.session.cwd,
				sessionId: opts.session.handle.id,
				goal:
					findLastUserMessage(messages)?.type === "user" &&
					typeof findLastUserMessage(messages)?.content === "string"
						? userRequestText(findLastUserMessage(messages)!.content as string)
						: "",
				home: opts.evolution?.home,
			})
		: null;
	const actOpened = actMirror?.open() ?? null;
	const operationManager = new LocalToolOperationManager();
	const unsubscribeOperations = actMirror
		? operationManager.subscribe(({ operation }: ToolOperationUpdate) => {
				const { result: _result, ...safeOperation } = operation;
				actMirror.record({
					type: "tool_operation",
					operation: {
						...safeOperation,
						...(operation.result ? { resultIsError: operation.result.isError === true } : {}),
					},
				});
			})
		: () => {};
	let lastRecordedLifecycle = "";
	let intraRunCompacted = false;
	try {
		if (process.env.SVELKA_DEBUG_RENDERLOOP === "1") {
			const fs = await import("node:fs");
			fs.appendFileSync("/tmp/nakata-spin.log", `${Date.now()} runQuery.before-engine\n`);
		}
		for await (const event of runAgent({
			provider: executionProvider,
			systemPrompt: effectiveSystemPrompt,
			model: opts.model,
			maxTokens: opts.maxTokens,
			reasoningEffort: opts.reasoningEffort,
			tools: executionTools,
			prefixStableTools: opts.prefixStableTools ?? true,
			// The raw executor is used only on the legacy path (toolRunner undefined);
			// when a runner is present the engine gates+executes through it instead.
			executeTool: opts.executeTool,
			toolRunner: executionRunner,
			messages,
			maxTurns: opts.maxTurns,
			silentToolThreshold: opts.silentToolThreshold,
			doomLoopPolicy: opts.doomLoopPolicy,
			turnBudgetPolicy: opts.turnBudgetPolicy,
			maxContextTokens: opts.maxContextTokens,
			cacheSessionId: opts.cacheSessionId ?? opts.session?.handle.id,
			initialContextTokens: opts.initialContextTokens ?? opts.compact?.knownContextTokens,
			initialContextChars: opts.initialContextChars,
			onProviderRequest: opts.onProviderRequest,
			currentPlan: renderPlanForTurn,
			summarizeWorkingSet: (opts.compact?.intraRun !== false && (opts.compact?.enabled || opts.compact?.intraRun === true))
				? async (working) => {
					const summarized = await precompactMessages(
						{ ...opts, compact: { ...opts.compact, enabled: true, thresholdTokens: 0, knownContextTokens: undefined } },
						working,
					);
					if (summarized.ok && summarized.messages !== working) {
						intraRunCompacted = true;
					}
					return summarized.ok ? summarized.messages : working;
				}
				: undefined,
			maxMs: opts.maxMs,
			signal: opts.signal,
			drainPendingUserMessages: () => {
				const pulled = [
					...(opts.drainPendingUserMessages?.() ?? []),
					...(opts.session ? drainSwarmNotifications(opts.session.cwd, opts.session.handle.id) : []),
				];
				if (pulled.length > 0) {
					for (const text of pulled) ruleArchive.applyUserText(text);
					if (opts.session) {
						saveTaskRuleArchive(
							opts.session.cwd,
							opts.session.handle.id,
							ruleArchive.snapshot(),
							opts.evolution?.home,
						);
					}
				}
				return pulled;
			},
			drainPendingSystemMessages: opts.drainPendingSystemMessages,
			waitForPendingUserMessages: opts.session
				? (waitSignal) => waitForSwarmNotifications(opts.session!.cwd, opts.session!.handle.id, waitSignal)
				: undefined,
			steering: opts.steering,
			completionGate,
			verifyGate: opts.verifyGate,
			verifierModel: opts.verifierModel,
			verifyGateStrict: opts.verifyGateStrict,
			verifyGateMaxRetries: opts.verifyGateMaxRetries,
			adaptiveTurns: opts.adaptiveTurns,
			adaptiveMaxTurns: opts.adaptiveMaxTurns,
			executionPolicy: adaptivePolicy ?? undefined,
			// V1.1: route every no-tool Attempt termination through the durable Act
			// lifecycle. When an Act mirror exists (session-backed query), the engine
			// classifies the gate decision into an AttemptResult, advanceExecution
			// commits the transition with expectedCursor, and the engine obeys it.
			// The mirror marks itself closed on a terminal transition, so the M3
			// closeFromGate path below becomes a no-op — one lifecycle truth. When
			// there is no Act (ephemeral/sub-agent), this is undefined and the engine
			// keeps its legacy inline behavior.
			executionAuthority: actOpened ? actMirror?.authority() : undefined,
			operationManager,
			stopHook: async ({ stopHookActive, lastAgentMessage }) => {
				const userOutcome = opts.hooks
					? await opts.hooks.run("Stop", {
						stop_hook_active: stopHookActive,
						...(lastAgentMessage ? { last_agent_message: lastAgentMessage } : {}),
					})
					: undefined;
				const openPlanReason = stopHookActive ? null : pendingWorkReason();
				const internalReason =
					openPlanReason && getModeOverride() === "plan"
						? `${openPlanReason} Exit plan mode and execute now.`
						: openPlanReason;
				return composeStopOutcome(
					internalReason,
					userOutcome
						? {
							blocked: userOutcome.blocked,
							stop: userOutcome.stop,
							reason: userOutcome.reason,
							stopReason: userOutcome.stopReason,
							additionalContext: userOutcome.additionalContext,
						}
						: undefined,
				);
			},
		})) {
			if (terminalEventSeen) continue;
			if (event.type === "done" || event.type === "error") {
				terminalEventSeen = true;
				if (recordRoute && !opts.signal?.aborted && event.outcome !== "BLOCKED" && event.outcome !== "INCONCLUSIVE") {
					if (event.type === "error") recordRoute("error");
					else if (event.outcome === "VERIFIED") recordRoute("verified");
					else if (event.outcome === "FAILED") recordRoute("failed");
				}
				recordRoute = undefined;
			}
			evolutionObserver?.observe(event);
			// M2: mirror each engine event into the durable Act (best-effort, no-op
			// after the Act closes). The terminal `done` event is closed below, not
			// recorded as a plain step, so it maps to the Act's terminal status.
			// Persist execution boundaries, not transport chunks. Text already goes
			// to the session transcript; one Act commit per delta replays the entire
			// journal and rewrites its snapshot on the rendering thread.
			let recordActEvent = !["done", "text", "thinking", "tool_progress", "tool_output", "usage", "assistant_committed", "context_message"].includes(event.type);
			// A countdown changes the display, not execution state. Persisting each
			// tick would turn an idle rate-limit wait into repeated disk writes.
			if (event.type === "activity" && event.activity?.id?.startsWith("retry-wait-")) recordActEvent = false;
			if (event.type === "lifecycle") {
				const lifecycle = event.lifecycle;
				const key = JSON.stringify([lifecycle?.state, lifecycle?.status, lifecycle?.terminal, lifecycle?.reason, lifecycle?.attempt?.attemptId]);
				recordActEvent = key !== lastRecordedLifecycle;
				lastRecordedLifecycle = key;
			}
			if (recordActEvent)
				actMirror?.record(
					event.type === "error"
						? {
								type: event.type,
								providerFailure: event.providerFailure,
								...(typeof event.error === "string" && { error: event.error.slice(0, 500) }),
								...(event.outcome !== undefined && { outcome: event.outcome }),
							}
						: { type: event.type, ...(event.lifecycle ? { lifecycle: event.lifecycle } : {}) },
				);
			// Accumulate state for session persistence.
			switch (event.type) {
				case "context_message":
					// Persist engine-injected notices/nudges in exact wire order so
					// session reload reproduces the exact cached prefix without
					// surfacing internal harness prompts to UI consumers.
					if (opts.session && event.contextMessage) {
						appendMessage(opts.session.handle, event.contextMessage);
					}
					continue;
				case "steered":
					// The engine already added this mid-run user instruction to its
					// in-memory context. Persist it before the next assistant output so
					// a later turn or resumed session sees the same conversation.
					if (opts.session && event.content) {
						appendMessage(opts.session.handle, { type: "user", content: event.content });
					}
					break;
				case "text": {
					if (!event.content) break;
					const processed = streamGuard.processTextChunk(sanitizeUntrustedModelOutput(event.content));
					if (processed.released) {
						yield {
							...processed.released,
							content: sanitizeUntrustedModelOutput(processed.released.content ?? ""),
						};
					}
					event.content = sanitizeUntrustedModelOutput(processed.emittedContent);
					break;
				}

				case "thinking":
					if (event.content) {
						event.content = guardPersisted(event.content);
						accumulatedThinking.append(event.content);
					}
					break;

				case "tool_call": {
					const rawCall = event.toolCall;
					const processed = streamGuard.processToolCall(rawCall);
					if (processed.prefixText) yield { type: "text", content: processed.prefixText };
					if (rawCall) {
						if (processed.narration) yield processed.narration;
						pendingToolCalls.push(rawCall);
						// Execution keeps the original call inside the engine; callers see
						// a deep-sanitized copy so previews cannot disclose tokens.
						event.toolCall = processed.sanitizedCall;
					}
					break;
				}

				case "assistant_committed":
					// Seal the assistant turn before its tool results run so an
					// interrupted long tool cannot erase it.
					persistAssistantTurnIfNeeded(false);
					continue;
				case "tool_result":
					if (event.toolResult?.isError) {
						streamGuard.markToolError();
					}
					if (opts.session && event.toolResult) {
						persistAssistantTurnIfNeeded(false);
						const { toolCallId, content, isError, images } = event.toolResult;
						const toolCall = pendingToolCalls.find((c) => c.id === toolCallId);
						appendMessage(opts.session.handle, {
							type: "tool_result",
							toolCallId,
							toolName: toolCall?.name ?? "unknown",
							content: guardPersisted(content),
							isError,
							images,
						});
					}
					break;

				case "turn_done": {
					const heldText = drainGreetingFilter();
					if (heldText) yield { type: "text", content: sanitizeUntrustedModelOutput(heldText) };
					const released = streamGuard.releaseActivityBufAsText();
					if (released) {
						yield { ...released, content: sanitizeUntrustedModelOutput(released.content ?? "") };
					}
					persistAssistantTurnIfNeeded(true);
					const tail = streamGuard.flushTurnGuardAndReset();
					if (tail) yield { type: "text", content: sanitizeUntrustedModelOutput(tail) };
					accumulatedText.clear();
					accumulatedThinking.clear();
					pendingToolCalls.length = 0;
					turn.assistantPersistedThisTurn = false;
					streamGuard.resetTurnNarration();
					break;
				}

				case "done": {
					const released = streamGuard.releaseActivityBufAsText();
					if (released) {
						yield { ...released, content: sanitizeUntrustedModelOutput(released.content ?? "") };
					}
					streamGuard.clearNarrationBuffer();
					yield* handleQueryDone({ event, opts, turn, accumulatedText, accumulatedThinking, pendingToolCalls, guardedPrompt, drainGreetingFilter, guardPersisted, guardValue, guardedToolCalls, turnStart, gitBaseline, actMirror, evolutionObserver, finishEpisode, injection, originalUserText, retrievedMemoryIdsForFeedback, intraRunCompacted });
					break;
				}

				case "error": {
					const released = streamGuard.releaseActivityBufAsText();
					if (released) {
						yield { ...released, content: sanitizeUntrustedModelOutput(released.content ?? "") };
					}
					streamGuard.clearNarrationBuffer();
					yield* handleQueryError({ event, opts, turn, accumulatedText, accumulatedThinking, pendingToolCalls, guardedPrompt, drainGreetingFilter, guardPersisted, guardValue, guardError, evolutionObserver, finishEpisode, turnStart, retrievedMemoryIdsForFeedback });
					break;
				}
			}

			// Always re-yield every event to the caller.
			yield event;
		}
	} finally {
		if (opts.session) await cancelSessionSwarms(opts.session.cwd, opts.session.handle.id);
		if (opts.session && opts.signal?.aborted) {
			try {
				const { cancelSessionsForParent } = await import("../director/session-list.ts");
				await cancelSessionsForParent(opts.session.handle.id);
			} catch {
				/* scoped cleanup never fails the teardown */
			}
		}
		unsubscribeOperations();
		if (evolutionObserver && !episodeLifecycle.isTerminalRecorded()) {
			const interrupted: EngineEvent = {
				type: "error",
				error: opts.signal?.aborted
					? "run interrupted before terminal event: user input or cancellation"
					: "run ended before terminal event",
				outcome: opts.signal?.aborted ? "BLOCKED" : "INCONCLUSIVE",
			};
			try {
				await finishEpisode(interrupted);
			} catch {
				/* The yielded terminal event reports persistence failures when possible. */
			}
		}
		actMirror?.close(opts.signal?.aborted ? "BLOCKED" : "FAILED", []);
		await guardSession?.dispose();
	}
}
