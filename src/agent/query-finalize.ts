// Terminal events of a runQuery turn, extracted from query.ts: what the query
// layer does when the engine reports `done` or `error` (persist the last
// assistant row, meter usage, close the Act, record the episode, and the
// detached memory/learning writes). The engine decides; this records.

import { basename, dirname } from "node:path";
import type { ActMirror } from "../act/index.ts";
import { correctionRuntimeContextAsync } from "../corrections/observer.ts";
import { learnProductionTasteTurn } from "../corrections/production-learning.ts";
import { recordModelCall } from "../cost-router/index.ts";
import { isConversationalEvidence } from "../evolution/completion-gate.ts";
import { type EvolutionObserver, terminalOutcomeForError } from "../evolution/observer.ts";
import { feedbackSuccessForOutcome, recordMemoryFeedback } from "../memory/mnemonics-feedback.ts";
import { writeTurnMemory } from "../memory/mnemonics-writeback.ts";
import { writeSemanticFacts } from "../memory/semantic-facts.ts";
import { appendMessage, rewriteSession } from "../session/store.ts";
import { addUsage, estimateCost } from "../session/usage.ts";
import type { ConversationMessage, ProviderFailure, ToolCall } from "../types/core.ts";
import type { StreamingText } from "../utils/streaming-text.ts";
import type { EngineEvent } from "./engine-events.ts";
import { sanitizeUntrustedModelOutput } from "./execution-guard.ts";
import { gitDiffStatDelta } from "./git-diff-stat.ts";
import { StreamGuard } from "./output-guard.ts";
import type { QueryOptions } from "./query.ts";
import { redactSecrets } from "./secret-guard.ts";
import { isWorkStateEmpty, loadTaskState, reliableActionFromTerminalEvidence, saveWorkState } from "./workstate.ts";

/** Derive the home root from a session path (<home>/.svelka|.nakata/projects/<enc>/<id>.jsonl)
 *  so isolated-home sessions and tests never leak usage files into real ~/.nakata/projects. */
export function deriveHomeFromSessionPath(sessionPath: string | undefined): string | undefined {
	if (!sessionPath) return undefined;
	const projectDir = dirname(sessionPath);
	const projectsRoot = dirname(projectDir);
	if (basename(projectsRoot) !== "projects") return undefined;
	const storeRoot = dirname(projectsRoot);
	const storeName = basename(storeRoot);
	if (storeName !== ".svelka" && storeName !== ".nakata") return undefined;
	return dirname(storeRoot);
}

/** Terminal-RSI SPR: observed verified success plus productive/(productive + dead). */
export function computeTerminalSprScore(
	outcome: string | undefined,
	evidence: EngineEvent["completionEvidence"],
): number | undefined {
	if (!evidence) return outcome === "VERIFIED" ? 1 : outcome === "FAILED" ? 0 : undefined;
	const success = outcome === "VERIFIED" ? 1 : 0;
	const productive = (evidence.tests ?? []).filter((test) => test.status === "passed").length
		+ ((evidence.mutations?.length ?? 0) > 0 ? 1 : 0)
		+ ((evidence.toolCallCount ?? 0) > 0 ? 1 : 0);
	const dead = (evidence.tests ?? []).filter((test) => test.status === "failed").length
		+ Math.max(0, (evidence.attemptedToolCallCount ?? 0) - (evidence.toolCallCount ?? 0));
	return Math.round((success + (productive + dead > 0
		? productive / (productive + dead) : (success === 1 ? 1 : 0))) * 10_000) / 10_000;
}

/** Per-run stream state the turn-event handlers share with runQuery. */
export interface QueryTurnState {
	/** Redacts system-prompt spans from streamed text; replaced at each turn boundary. */
	streamGuard: StreamGuard;
	// True once this turn's assistant message has been persisted (it is written
	// BEFORE its tool_results so the JSONL replay order stays valid).
	assistantPersistedThisTurn: boolean;
	/** Guarded final assistant text, the input to episodic memory writeback. */
	completedAssistantTextForMemory: string;
}

/** What the `done` handler reads from runQuery. Values are taken when the
 *  event arrives; stream state it replaces lives on `turn`. */
export interface QueryDoneInput {
	event: EngineEvent;
	opts: QueryOptions;
	turn: QueryTurnState;
	accumulatedText: StreamingText;
	accumulatedThinking: StreamingText;
	pendingToolCalls: ToolCall[];
	guardedPrompt: string;
	drainGreetingFilter: () => string | null;
	guardPersisted: (s: string) => string;
	guardValue: (value: unknown) => unknown;
	guardedToolCalls: () => ToolCall[];
	/** performance.now() when this runQuery invocation started its provider loop. */
	turnStart: number;
	/** Git working-tree snapshot at turn start (null outside a git repo / without a session). */
	gitBaseline: string | null;
	actMirror: ActMirror | null;
	evolutionObserver: EvolutionObserver | null;
	finishEpisode: (event: EngineEvent) => Promise<void>;
	injection: { flagged: boolean };
	originalUserText: string | undefined;
	retrievedMemoryIdsForFeedback: number[];
	intraRunCompacted?: boolean;
}

/** Guard `event.messages` at turn end while skipping historical non-assistant records already persisted in prior turns. */
function guardEventMessages(
	messages: ConversationMessage[],
	priorMessages: readonly ConversationMessage[] | undefined,
	guardValue: (value: unknown) => unknown,
): ConversationMessage[] {
	if (messages.length === 0) return messages;
	const historical = priorMessages && priorMessages.length > 0 ? new Set(priorMessages) : null;
	let copy: ConversationMessage[] | null = null;
	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i]!;
		if (historical !== null && historical.has(msg) && msg.type !== "assistant") {
			continue;
		}
		const guarded = guardValue(msg) as ConversationMessage;
		if (guarded !== msg) {
			if (!copy) copy = messages.slice();
			copy[i] = guarded;
		}
	}
	return copy ?? messages;
}

export async function* handleQueryDone(input: QueryDoneInput): AsyncGenerator<EngineEvent, void> {
	const { event, opts, turn, accumulatedText, accumulatedThinking, pendingToolCalls, guardedPrompt, drainGreetingFilter, guardPersisted, guardValue, guardedToolCalls, turnStart, gitBaseline, actMirror, evolutionObserver, finishEpisode, injection, originalUserText, retrievedMemoryIdsForFeedback, intraRunCompacted } = input;
	// StreamGuard may be holding the last <= 7 words. Flush before constructing
	// either the session transcript or the episodic memory; accumulatedText
	// already contains RAW input (before streamGuard.push), so avoid appending a
	// second copy when the held tail is present in that accumulator.
	const heldText = drainGreetingFilter();
	if (heldText) yield { type: "text", content: sanitizeUntrustedModelOutput(heldText) };
	const tail = sanitizeUntrustedModelOutput(redactSecrets(turn.streamGuard.flush()).text);
	const persistedText = sanitizeUntrustedModelOutput(guardPersisted(accumulatedText.value()));
	const safeTail = guardPersisted(tail);
	turn.completedAssistantTextForMemory = safeTail && !persistedText.endsWith(safeTail)
		? persistedText + safeTail : persistedText;
	if (tail) yield { type: "text", content: tail };
	turn.streamGuard = new StreamGuard(guardedPrompt);
	const serving = opts.provider as {
		servingModel?: string;
		servingProvider?: typeof opts.provider.type;
	};
	if (event.messages) {
		event.messages = guardEventMessages(event.messages, opts.messages, guardValue);
	}
	// Persist the final assistant turn (a text-only last turn ends with
	// 'done', not turn_done). Skip if already persisted this turn.
	if (
		opts.session &&
		!turn.assistantPersistedThisTurn &&
		(accumulatedText.length > 0 || pendingToolCalls.length > 0)
	) {
		const finalMsg: ConversationMessage = {
			type: "assistant",
			content: turn.completedAssistantTextForMemory,
			toolCalls:
				pendingToolCalls.length > 0 ? guardedToolCalls() : undefined,
			thinking: accumulatedThinking.length > 0
				? guardPersisted(accumulatedThinking.value())
				: undefined,
		};
		appendMessage(opts.session.handle, finalMsg);
	}
	// Persist this run's cumulative token usage alongside the session, plus
	// the real current context size (last call's input) for the TUI readout.
	if (opts.session && event.usage) {
		const apiMs = Math.round(performance.now() - turnStart);
		// After a fallback the answering provider is not the requested one; bill
		// and label the model that actually served the turn.
		const billedModel = serving.servingModel ?? opts.model;
		const billedProvider = serving.servingProvider ?? opts.provider.type;
		const cost = estimateCost(
			billedProvider,
			billedModel,
			event.usage.input,
			event.usage.output,
			event.usage.cacheHit ?? 0,
			event.usage.cacheMiss ?? 0,
		);
		// Track in the in-memory cost router (TUI cost bar).
		recordModelCall(
			billedModel,
			billedProvider,
			event.usage.input,
			event.usage.output,
			event.usage.cacheHit ?? 0,
			event.usage.cacheMiss ?? 0,
		);
		const codeChanges =
			gitBaseline !== null
				? await gitDiffStatDelta(opts.session.cwd, gitBaseline)
				: undefined;
		const sessionHome = deriveHomeFromSessionPath(opts.session.handle.path);
		addUsage(opts.session.cwd, opts.session.handle.id, {
			model: billedModel,
			input: event.usage.input,
			output: event.usage.output,
			cacheHit: event.usage.cacheHit,
			cacheMiss: event.usage.cacheMiss,
			context: event.contextTokens,
			apiDurationMs: apiMs,
			costUsd: cost,
			codeChanges,
		}, sessionHome);
	}
	if (
		intraRunCompacted &&
		opts.session &&
		!opts.compact?.priorCapped &&
		Array.isArray(event.messages) &&
		event.messages.length > 0
	) {
		try {
			rewriteSession(opts.session.handle, event.messages);
		} catch {
			/* best-effort persistence; session transcript remains valid */
		}
	}
	accumulatedText.clear();
	accumulatedThinking.clear();
	pendingToolCalls.length = 0;
	// Stop hooks already ran inside runAgent before terminal completion,
	// where a block can re-drive sampling in the same task.
	// M3: the completion gate (not model prose, not a DONE sentinel, not the
	// absence of tool calls) is the AUTHORITY for whether the Act becomes
	// terminal VERIFIED. event.outcome IS the gate's decision (the engine
	// sets it from completionGate.evaluate); event.completionEvidence is the
	// gate's real evidence. closeFromGate derives HONEST evidence from it and
	// enforces the M1 invariant: VERIFIED requires derivable evidence, else it
	// closes INCONCLUSIVE (never a fabricated verified). Continuation policy
	// is unchanged — the gate's own retry loop (bounded by maxCorrectiveRetries,
	// maxTurns, doom-loop, silent-tool) already rejected any premature claim
	// BEFORE this terminal event fired. Best-effort; never throws.
	{
		// Gate removed (70decc04): the engine's trusted-stop path mints
		// completionEvidence WITHOUT workspace mutations (empty list +
		// toolCallCount only). The observer holds the real mutation diff
		// and tool classification, so it is the terminal evidence shown to
		// the Act, evolution store, and TUI.
		const observed = evolutionObserver?.collect(
			event.stopReason,
		);
		if (observed) {
			const trusted = event.completionEvidence;
			// Merge, don't clobber: the engine's trusted-stop mint carries no
			// continuationIntent by construction — once the bounded
			// continuation nudges are exhausted the engine HAS decided the
			// stop is final. Keep the observer's grounded facts (mutations,
			// workspace hashes, tool classification) but honor the engine's
			// terminal semantics, so a stale attempt-scoped continuation
			// proposal cannot demote the trusted VERIFIED to INCONCLUSIVE at
			// the Act close (db224ac6 regression: blind clobber).
			event.completionEvidence = trusted
				? { ...observed, continuationIntent: trusted.continuationIntent ?? false }
				: observed;
		}
		const ce = event.completionEvidence;
		const mutations = ce?.mutations ?? [];
		const conversational = ce !== undefined && isConversationalEvidence(ce);
		actMirror?.closeFromGate(
			(event.outcome ?? "INCONCLUSIVE") as Parameters<
				NonNullable<typeof actMirror>["closeFromGate"]
			>[0],
			{
				evidenceComplete:
					observed?.evidenceComplete ?? ce?.evidenceComplete,
				mutations,
				tests: ce?.tests,
				conversational,
				toolCallCount: ce?.toolCallCount,
			},
		);
	}
	try { await finishEpisode(event); }
	catch (error) {
		event.outcome = "INCONCLUSIVE";
		event.completionMessage = `Evolution outcome could not be persisted: ${error instanceof Error ? error.message : String(error)}`;
	}

	if (opts.session) {
		const reliableAction = reliableActionFromTerminalEvidence({
			outcome: event.outcome,
			stopReason: event.stopReason,
			evidence: event.completionEvidence,
		});
		if (reliableAction) {
			try {
				const currentWorkState = loadTaskState(opts.session.cwd, opts.session.handle.id);
				if (!isWorkStateEmpty(currentWorkState)) {
					saveWorkState(opts.session.cwd, {
						...currentWorkState,
						lastReliableAction: reliableAction,
					}, opts.session.handle.id);
				}
			} catch {
				/* advisory checkpoint; stale revisions fail rather than clobber newer state */
			}
		}
	}

	// Feedback must observe the FINAL terminal outcome. Evolution
	// persistence can demote a provisional VERIFIED result above;
	// recording success before that point would teach memory from a
	// turn that ultimately finished INCONCLUSIVE.
	const memoryFeedbackSuccess = feedbackSuccessForOutcome(event.outcome);
	if (
		memoryFeedbackSuccess !== null &&
		retrievedMemoryIdsForFeedback.length > 0 &&
		!(
			event.completionEvidence !== undefined &&
			isConversationalEvidence(event.completionEvidence)
		)
	) {
		void recordMemoryFeedback({
			ids: retrievedMemoryIdsForFeedback,
			success: memoryFeedbackSuccess,
			signal: opts.signal,
		});
	}

	// Episodic memory writeback: keep long-term memory aligned with
	// successful work without polluting it with greetings or prompt
	// injection attempts. Detached and fail-open: memory durability
	// never changes the completed user turn.
	if (
		opts.session &&
		!injection.flagged &&
		originalUserText?.trim() &&
		turn.completedAssistantTextForMemory.trim() &&
		!(
			event.completionEvidence !== undefined &&
			isConversationalEvidence(event.completionEvidence)
		)
	) {
		const episodicWrite = writeTurnMemory({
			userText: originalUserText,
			assistantText: turn.completedAssistantTextForMemory,
			cwd: opts.session.cwd,
			sessionId: opts.session.handle.id,
			outcome: event.outcome,
			sprScore: computeTerminalSprScore(event.outcome, event.completionEvidence),
			signal: opts.signal,
		});
		const semanticWrite = writeSemanticFacts({
			provider: opts.provider,
			model: serving.servingModel ?? opts.model,
			userText: originalUserText,
			assistantText: turn.completedAssistantTextForMemory,
			cwd: opts.session.cwd,
			sessionId: opts.session.handle.id,
			outcome: event.outcome,
			signal: opts.signal,
		});
		if (opts.trackBackgroundTask) {
			opts.trackBackgroundTask(episodicWrite);
			opts.trackBackgroundTask(semanticWrite);
		} else {
			void episodicWrite;
			void semanticWrite;
		}
	}
	// Adaptive inference is advisory. Run it only after a real successful
	// terminal event, from the caller-supplied original user text. Resolve
	// project identity and call the learner in a detached task so neither
	// provenance work nor provider latency can delay or corrupt `done`.
	if (opts.session && !injection.flagged && originalUserText?.trim()) {
		const { cwd, handle } = opts.session;
		const tasteProvider = opts.provider;
		const tasteModel = serving.servingModel ?? opts.model;
		const tasteHome = opts.corrections?.home;
		const tasteSignal = opts.signal;
		void (async () => {
			try {
				const runtime = await correctionRuntimeContextAsync(cwd, handle.id);
				await learnProductionTasteTurn({
					provider: tasteProvider,
					model: tasteModel,
					sessionId: handle.id,
					projectId: runtime.projectId,
					userText: originalUserText,
					...(tasteHome !== undefined ? { home: tasteHome } : {}),
					...(tasteSignal ? { signal: tasteSignal } : {}),
				});
			} catch {
				/* Adaptive learning must never affect the completed user turn. */
			}
		})();
	}
}

/** What the `error` handler reads from runQuery. */
export interface QueryErrorInput {
	event: EngineEvent;
	opts: QueryOptions;
	turn: QueryTurnState;
	accumulatedText: StreamingText;
	accumulatedThinking: StreamingText;
	pendingToolCalls: ToolCall[];
	guardedPrompt: string;
	drainGreetingFilter: () => string | null;
	guardPersisted: (s: string) => string;
	guardValue: (value: unknown) => unknown;
	guardError: (msg: string, failure?: ProviderFailure) => string;
	evolutionObserver: EvolutionObserver | null;
	finishEpisode: (event: EngineEvent) => Promise<void>;
	/** Optional run start for failed-turn API latency metering. */
	turnStart?: number;
	retrievedMemoryIdsForFeedback?: number[];
}

export async function* handleQueryError(input: QueryErrorInput): AsyncGenerator<EngineEvent, void> {
	const { event, opts, turn, accumulatedText, accumulatedThinking, pendingToolCalls, guardedPrompt, drainGreetingFilter, guardPersisted, guardValue, guardError, evolutionObserver, finishEpisode, turnStart, retrievedMemoryIdsForFeedback = [] } = input;
	const heldText = drainGreetingFilter();
	if (heldText) yield { type: "text", content: heldText };
	const tail = redactSecrets(turn.streamGuard.flush()).text;
	if (tail) yield { type: "text", content: tail };
	turn.streamGuard = new StreamGuard(guardedPrompt);
	// Raw stream chunks already contain the held-back suffix. Reconcile only
	// when a caller's accumulator doesn't include the flushed safe suffix.
	const persistedText = guardPersisted(accumulatedText.value());
	const safeTail = guardPersisted(tail);
	const finalPartialText = safeTail && !persistedText.endsWith(safeTail)
		? persistedText + safeTail : persistedText;
	const serving = opts.provider as {
		servingModel?: string;
		servingProvider?: typeof opts.provider.type;
	};
	const billedModel = serving.servingModel ?? opts.model;
	const billedProvider = serving.servingProvider ?? opts.provider.type;
	if (event.error) event.error = guardError(event.error, event.providerFailure);
	if (event.messages) {
		event.messages = guardEventMessages(event.messages, opts.messages, guardValue);
	}
	// An interrupted answer is still transcript data. Persist partial
	// prose before clearing it; never turn it into a completed answer or
	// persist unexecuted tool calls as successful work.
	if (opts.session && !turn.assistantPersistedThisTurn && finalPartialText.length > 0) {
		appendMessage(opts.session.handle, {
			type: "assistant", content: finalPartialText,
		});
		turn.assistantPersistedThisTurn = true;
	}
	// Meter usage accrued before the failure (carried on the error event).
	if (opts.session && event.usage) {
		const cost = estimateCost(
			billedProvider, billedModel, event.usage.input, event.usage.output,
			event.usage.cacheHit ?? 0, event.usage.cacheMiss ?? 0,
		);
		recordModelCall(
			billedModel, billedProvider, event.usage.input, event.usage.output,
			event.usage.cacheHit ?? 0, event.usage.cacheMiss ?? 0,
		);
		const sessionHome = deriveHomeFromSessionPath(opts.session.handle.path);
		addUsage(opts.session.cwd, opts.session.handle.id, {
			model: billedModel,
			input: event.usage.input,
			output: event.usage.output,
			cacheHit: event.usage.cacheHit,
			cacheMiss: event.usage.cacheMiss,
			context: event.contextTokens,
			...(turnStart !== undefined ? { apiDurationMs: Math.round(performance.now() - turnStart) } : {}),
			costUsd: cost,
		}, sessionHome);
	}
	// Reset accumulators; the error event will bubble to the caller below.
	accumulatedText.clear();
	accumulatedThinking.clear();
	pendingToolCalls.length = 0;
	if (evolutionObserver) event.outcome = terminalOutcomeForError(event);
	try { await finishEpisode(event); }
	catch { event.outcome = "INCONCLUSIVE"; }
	if (event.outcome === "FAILED" && !opts.signal?.aborted) {
		if (retrievedMemoryIdsForFeedback.length > 0) {
			void recordMemoryFeedback({
				ids: retrievedMemoryIdsForFeedback, success: false, signal: opts.signal,
			});
		}
	}
}
