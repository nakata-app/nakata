// One provider call: stream translation, interruption classification and cleanup.
// Run-level history and steering budgets live in engine.ts; completion policy in
// turn-finalize.ts and tool execution in turn-loop.ts.
import type { LLMProvider } from "../provider/provider.ts";
import type { CompletionEvent, CompletionRequest, TokenUsage, ToolCall } from "../types/core.ts";
import type { EngineEvent } from "./engine-events.ts";
import type { LifecycleEvent, ProviderAttemptMetadata } from "./lifecycle.ts";
import { StreamingText } from "../utils/streaming-text.ts";
import { detectReasoningLoop, type ReasoningLoop } from "./reasoning-loop.ts";
import { withStallGuard } from "./stream-guard.ts";
import { recordProviderFailure } from "./provider-health.ts";

const MAX_TOOL_CALLS_PER_ATTEMPT = 64;
const REASONING_LOOP_CHECK_INTERVAL_CHARS = 1024;
const REASONING_LOOP_MIN_CHARS = 2048;

type AttemptResponse = {
	text: string;
	toolCalls: ToolCall[];
	leadThinking: string;
	/** Anthropic thinking-block signature for `leadThinking`; round-tripped
	 *  on the next request so the signed thinking block survives tool turns. */
	leadThinkingSignature?: string;
	reasoning: string;
	stopReason?: string;
	endTurn?: boolean;
	thinkingCapped: boolean;
	/** The response hit the output-token budget with nothing usable to salvage. */
	truncatedByBudget?: boolean;
	usage: TokenUsage;
	contextTokens: number;
};

type AttemptFailure = {
	kind: "failure";
	errorEvent?: EngineEvent;
	recoverable?: boolean;
	hadVisibleOutput?: boolean;
	deferred?: boolean;
	reason?: "reasoning_loop" | "context_overflow";
};

export type ProviderAttemptResult =
	| ({ kind: "response" | "steered" } & AttemptResponse)
	| AttemptFailure;

interface ProviderAttemptOptions {
	provider: LLMProvider;
	limits: ReturnType<typeof readProviderAttemptLimits>;
	request: CompletionRequest;
	usage: TokenUsage;
	contextTokens: number;
	steeringSignal?: AbortSignal;
	deadline: number | null;
	maxMs?: number;
	attempt: ProviderAttemptMetadata;
	/** Let the engine suppress a transient transport error while it safely
	 * reconciles already-committed tool results. Direct callers keep legacy
	 * behavior because the default is false. */
	deferRecoverableErrors?: boolean;
	emitLifecycle: (state: LifecycleEvent["state"], options: {
		status?: LifecycleEvent["status"]; reason?: string; attempt?: ProviderAttemptMetadata;
	}) => EngineEvent;
}

export async function* runProviderAttempt(opts: ProviderAttemptOptions): AsyncGenerator<EngineEvent, ProviderAttemptResult> {
	const messages = opts.request.messages;
	const totalUsage = { ...opts.usage };
	let lastInput = opts.contextTokens;
	const { deadline, emitLifecycle } = opts;
	// A consumed steering notification must not poison the next attempt when
	// an embedder retains the same controller after acknowledging the message.
	const steeringSignal = opts.steeringSignal?.aborted ? undefined : opts.steeringSignal;
	const { attemptId } = opts.attempt;
	const assistantText = new StreamingText();
	const pendingCalls: ToolCall[] = [];
	// Tool result routing and provider replay both use tool-call ids as foreign
	// keys. A missing or duplicated id makes two independent calls ambiguous and
	// can attach a result to the wrong action. Validate before any tool escapes
	// this provider attempt; provider adapters may normalize arguments but must
	// not be trusted to repair identity.
	const seenToolCallIds = new Set<string>();
	let stopReason: string | undefined;
	let endTurn: boolean | undefined;
	let steeringInterrupted = false;
	const { THINKING_TIMEOUT_MS, STALL_TIMEOUT_MS, PROVIDER_CALL_TIMEOUT_MS, MAX_THINKING_TOKENS } = opts.limits;
	let streamStalled = false;
	let callTimedOut = false;
	let reasoningStreamActive = false;

	// External watchdog: fires even if the provider stream hangs
	// (no events at all). Combined with opts.request.signal so both user Esc
	// and the watchdog can abort the provider call independently.
	const watchdog = new AbortController();
	let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
	let thinkingCapped = false;
	const armWatchdog = (): void => {
		if (THINKING_TIMEOUT_MS <= 0) return;
		if (watchdogTimer) clearTimeout(watchdogTimer);
		watchdogTimer = setTimeout(() => watchdog.abort(), THINKING_TIMEOUT_MS);
	};
	const disarmWatchdog = (): void => {
		if (watchdogTimer) {
			clearTimeout(watchdogTimer);
			watchdogTimer = null;
		}
	};
	let _evCount = 0;
	let thinkingTokensThisTurn = 0; // per-turn counter, checked against MAX_THINKING_TOKENS
	// Suppress a SECOND thinking phase: once the model has emitted real output
	// (text or a tool call) after its first reasoning block, any further
	// thinking is the model re-entering reasoning instead of answering. Drop it
	// from the UI so the transcript does not flood with repeated Thinking rows.
	// The token cap still counts it, so an infinite re-reasoning loop is still
	// reaped by MAX_THINKING_TOKENS.
	let outputEmittedThisTurn = false;
	const transportRecoverable = (error?: string, retryable?: boolean, providerRetryable?: boolean): boolean =>
		retryable === true ||
		providerRetryable === true ||
		/\b(?:timeout|timed out|etimedout|econnreset|connection|network|socket|fetch failed|stream (?:closed|stalled)|overloaded|rate.?limit|429|5\d\d)\b/i.test(error ?? "");
	// A context-window overflow is recoverable, but NOT by retrying the same
	// request: the next attempt must shrink the working set first (engine owns
	// that via contextOverflowScale). Classified separately so transport retry
	// does not hammer the same oversized prompt.
	const contextOverflowError = (error?: string): boolean =>
		/\b(?:context[\s_]?(?:window|length)|maximum context|prompt is too long|input is too long|too many tokens|reduce the (?:length|size)|context[\s_]?length[\s_]?exceeded|model_context_window_exceeded)\b/i.test(error ?? "");
	const failure = (
		errorEvent: EngineEvent,
		recoverable: boolean,
		reason?: AttemptFailure["reason"],
	): AttemptFailure => {
		// Preserve the historical public result shape for direct callers/tests.
		// Recovery metadata is an opt-in engine contract only.
		if (opts.deferRecoverableErrors !== true) return { kind: "failure" };
		return {
			kind: "failure",
			errorEvent,
			recoverable,
			hadVisibleOutput: outputEmittedThisTurn,
			deferred: recoverable,
			reason,
		};
	};
	// Private reasoning supports run-level loop detection. It must never become
	// assistant prose or evidence that an empty final answer completed the task.
	let postToolThinking = "";
	let reasoningLoopDetected: ReasoningLoop | null = null;
	let nextReasoningLoopCheckAt = REASONING_LOOP_MIN_CHARS;
	// LEAD thinking: the model's reasoning produced BEFORE any visible output
	// (text or tool call). Preserved on the assistant message so a retained-
	// reasoning wire (DeepSeek thinking mode) can round-trip it on the next
	// request. Empty on output-first turns, so ordinary chats are unaffected.
	let leadThinking = "";
	// Signature of the LEAD thinking block (Anthropic only). Kept separate
	// from the text so the round-trip stays verbatim.
	let leadThinkingSignature = "";

	// Provider stream wrapped in an idle stall guard: if the socket emits
	// nothing for STALL_TIMEOUT_MS the watchdog aborts it and the post-turn
	// block below reports "stream stalled" instead of letting the TUI freeze
	// forever on a hung connection (server sent nothing despite an open,
	// unacked request). tool execution happens OUTSIDE this stream (tool
	// results become separate engine events), so slow tools never trip it.
	const attemptMetadata = opts.attempt;
	// Absolute per-call deadline (see PROVIDER_CALL_TIMEOUT_MS): fires even
	// when the stream keeps emitting, unlike the stall guard and the
	// thinking watchdog. Aborts through the watchdog so providers that
	// observe request.signal end the stream via the normal error path.
	let callTimer: ReturnType<typeof setTimeout> | undefined;
	const clearCallTimer = (): void => {
		if (callTimer) {
			clearTimeout(callTimer);
			callTimer = undefined;
		}
	};
	const runDeadline = new AbortController();
	let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
	if (deadline !== null) {
		const remaining = deadline - Date.now();
		if (remaining <= 0) runDeadline.abort();
		else deadlineTimer = setTimeout(() => runDeadline.abort(), Math.min(remaining, 2_147_483_647));
	}
	const attemptSignal = AbortSignal.any([opts.request.signal, watchdog.signal, steeringSignal, runDeadline.signal].filter(Boolean) as AbortSignal[]);
	let streamFinished = false;
	let retryWaiting = false;
	let retryWaitReason: CompletionEvent["waitReason"];
	try {
		attemptSignal.throwIfAborted();
		armWatchdog();
		if (PROVIDER_CALL_TIMEOUT_MS > 0) {
			callTimer = setTimeout(() => {
				callTimedOut = true;
				watchdog.abort();
			}, PROVIDER_CALL_TIMEOUT_MS);
		}
		for await (const ev of withStallGuard(
			opts.provider.complete({
				...opts.request,
				signal: attemptSignal,
			}),
			() => reasoningStreamActive ? 0 : STALL_TIMEOUT_MS,
			() => {
				streamStalled = true;
				// The generator callback cannot yield. The post-loop branch emits
				// the stalled lifecycle event before publishing the terminal error.
				watchdog.abort();
			},
			attemptSignal,
		)) {
			if (++_evCount % 8 === 0) await new Promise((r) => setTimeout(r, 0));
			if (ev.type === "retry_wait") {
				retryWaiting = true;
				retryWaitReason = ev.waitReason;
				disarmWatchdog();
				clearCallTimer();
				if (deadline !== null && Date.now() >= deadline) {
					yield { type: "error", error: `time limit (${opts.maxMs}ms) exceeded`, usage: totalUsage, messages: [...messages] };
					return { kind: "failure" };
				}
				const waitMs = Math.max(0, ev.retryAfterMs ?? 0);
				// The next real attempt retains its timeout. Cooldown is not model
				// execution time; bound each timer to avoid JS timer overflow.
				if (PROVIDER_CALL_TIMEOUT_MS > 0) {
					callTimer = setTimeout(() => { callTimedOut = true; watchdog.abort(); }, Math.min(waitMs + PROVIDER_CALL_TIMEOUT_MS, 2_147_483_647));
				}
				yield { type: "activity", activity: { id: `retry-wait-${attemptId}`, phase: "recovering", importance: "quiet",
					message: ev.waitReason === "provider_slot"
						? "Waiting for shared provider capacity. The same task will resume."
						: `Waiting ${Math.ceil(waitMs / 1000)}s ${ev.status === 429 ? "due to rate limits" : "before retrying the connection"}. The same task will resume.` } };
				continue;
			}
			if (retryWaiting) {
				const waitReason = retryWaitReason;
				retryWaiting = false;
				retryWaitReason = undefined;
				armWatchdog();
				yield { type: "activity", activity: { id: `retry-wait-${attemptId}`, phase: "recovering", importance: "quiet",
					message: ev.type === "error"
						? "Retry stopped. Task context is preserved."
						: waitReason === "provider_slot"
							? "Provider capacity available. Resuming the same task."
							: "Connection restored. Resuming the same task." } };
			}
			if (ev.type === "text" && ev.content) {
				reasoningStreamActive = false;
				yield emitLifecycle("streaming", { attempt: attemptMetadata });
				armWatchdog(); // reset: model is producing real output
				outputEmittedThisTurn = true;
				assistantText.append(ev.content);
				yield { type: "text", content: ev.content };
			} else if (ev.type === "thinking" && ev.thinkingSignature && !ev.content) {
				// Anthropic thinking-block seal signal: not reasoning text — no token
				// counting, no loop detection, no UI forward. Stored so the signed
				// block can be echoed back on the next request.
				armWatchdog();
				if (!outputEmittedThisTurn) leadThinkingSignature = ev.thinkingSignature;
				continue;
			} else if (ev.type === "thinking" && ev.content) {
				reasoningStreamActive = true;
				// A thinking chunk is real provider activity. Rearm the inactivity
				// watchdog so healthy extended-reasoning streams are not killed at
				// an arbitrary wall-clock boundary. Runaway reasoning remains bounded
				// by MAX_THINKING_TOKENS and the loop detector. Operators may also
				// opt into an absolute PROVIDER_CALL_TIMEOUT_MS cap.
				armWatchdog();
				thinkingTokensThisTurn += Math.ceil(ev.content.length / 4);
				// Capture reasoning so a reasoning model that answers in the
				// thinking channel (deepseek-v4-flash-0731) is not mistaken for
				// an empty post-tool stop.
				postToolThinking += ev.content;
				// Detect a reasoning spiral while it is still streaming instead of
				// waiting until the provider attempt has already flooded the TUI/session.
				// The pure detector requires four repeated long sentences; checking only
				// every 1 KiB keeps this bounded even on extended-thinking models.
				if (
					!outputEmittedThisTurn &&
					postToolThinking.length >= nextReasoningLoopCheckAt
				) {
					nextReasoningLoopCheckAt = postToolThinking.length + REASONING_LOOP_CHECK_INTERVAL_CHARS;
					const loop = detectReasoningLoop(postToolThinking);
					if (loop) {
						reasoningLoopDetected = loop;
						disarmWatchdog();
						watchdog.abort();
						continue;
					}
				}
				// Retained reasoning: thinking emitted BEFORE any visible output
				// is the lead chain-of-thought for this turn. Preserving it lets
				// a reasoning wire (DeepSeek thinking mode REQUIRES the prior
				// reasoning_content round-trip; a 400 otherwise) keep the same
				// context on the next call. Post-output re-reasoning is NOT kept.
				if (!outputEmittedThisTurn) leadThinking += ev.content;
				if (thinkingTokensThisTurn > MAX_THINKING_TOKENS) {
					thinkingCapped = true;
					disarmWatchdog();
					watchdog.abort();
					if (!outputEmittedThisTurn) {
						yield { type: "thinking", content: ev.content };
					}
					continue;
				}
				// A second thinking phase (after text/tool output) is the model
				// re-entering reasoning instead of answering: drop it from the UI.
				if (!outputEmittedThisTurn) {
					yield { type: "thinking", content: ev.content };
				}
				continue;
			}
			// Any non-thinking event resets the watchdog.
			armWatchdog();
			// Args still streaming for a big Edit/Write: forward the growth ping so the
			// UI shows progress. Not pushed to pendingCalls (the call isn't sealed yet).
			if (ev.type === "tool_progress" && ev.toolProgress) {
				reasoningStreamActive = false;
				yield { type: "tool_progress", toolProgress: ev.toolProgress };
				continue;
			}
			if (ev.type === "tool_call" && ev.toolCall) {
				reasoningStreamActive = false;
				outputEmittedThisTurn = true;
				if (pendingCalls.length >= MAX_TOOL_CALLS_PER_ATTEMPT) {
					disarmWatchdog();
					clearCallTimer();
					yield {
						type: "error",
						error: `provider emitted more than ${MAX_TOOL_CALLS_PER_ATTEMPT} tool calls in one attempt`,
						usage: totalUsage,
						messages: [...messages],
					};
					return { kind: "failure" };
				}
				if (!ev.toolCall.id?.trim()) {
					disarmWatchdog();
					clearCallTimer();
					yield {
						type: "error",
						error: "provider emitted a tool call without a usable id; refusing ambiguous execution",
						usage: totalUsage,
						messages: [...messages],
					};
					return { kind: "failure" };
				}
				if (seenToolCallIds.has(ev.toolCall.id)) {
					disarmWatchdog();
					clearCallTimer();
					yield {
						type: "error",
						error: `provider emitted duplicate tool call id ${JSON.stringify(ev.toolCall.id)}; refusing ambiguous execution`,
						usage: totalUsage,
						messages: [...messages],
					};
					return { kind: "failure" };
				}
				seenToolCallIds.add(ev.toolCall.id);
				pendingCalls.push(ev.toolCall);
				// KALICI FIX: cumle bitmeden tool card araya girmesin.
				// Provider text/tool_call interleave etse bile, tool_call'i
				// hemen yield etme, buffer'la ve done sonrasi toplu yield et.
				// Boylece turn-state'de suspend/resume tek cumleyi bolmez, view'da
				// ayni logical assistant row resume olur. Once cumle, sonra tool.
				await yieldToUi();
			}
			if (ev.type === "done") {
				reasoningStreamActive = false;
				stopReason = ev.stopReason;
				endTurn = ev.endTurn;
				if (ev.usage) {
					totalUsage.input += ev.usage.input;
					totalUsage.output += ev.usage.output;
					if (ev.usage.cacheHit)
						totalUsage.cacheHit =
							(totalUsage.cacheHit ?? 0) + ev.usage.cacheHit;
					if (ev.usage.cacheMiss)
						totalUsage.cacheMiss =
							(totalUsage.cacheMiss ?? 0) + ev.usage.cacheMiss;
					lastInput = ev.usage.input;
					yield {
						type: "usage",
						usage: { ...totalUsage },
						contextTokens: lastInput,
					};
				}
				// A terminal done frame seals this provider attempt. Never accept
				// later text/tool/error frames from a broken or adversarial stream.
				break;
			}
			if (ev.type === "error") {
				disarmWatchdog();
				// Persist exhausted rate-limit/quota failures so the next turn does not
				// immediately hammer the same unhealthy provider again. Retry-After,
				// when present, remains authoritative through provider-health.
				if (ev.status === 429 || ev.status === 402) {
					recordProviderFailure(opts.provider.type, new Error(ev.error), Date.now(), {
						status: ev.status, retryAfterMs: ev.retryAfterMs,
					});
				}
				if (
					steeringSignal?.aborted &&
					!opts.request.signal?.aborted &&
					!watchdog.signal.aborted
				) {
					steeringInterrupted = true;
					break;
				}
				// User cancellation owns terminal classification even when a provider
				// converts AbortError into its own error event. Break to the common
				// post-stream branch so callers always receive the canonical message.
				if (opts.request.signal?.aborted) break;
				// Providers catch an AbortError and surface it as a generic error
				// event ("Request was aborted."), so OUR watchdog abort (thinking
				// cap or timeout) lands HERE, not at the post-loop check. When the
				// abort was ours (not a user Esc on opts.request.signal), break so the
				// post-loop block can emit the precise reason; a genuine provider
				// error still surfaces unchanged.
				if (runDeadline.signal.aborted || watchdog.signal.aborted) break;
				// Carry the usage accrued on completed turns so it is still metered.
				clearCallTimer();
				const errorEvent: EngineEvent = {
					type: "error",
					error: ev.error,
					providerFailure: ev.providerFailure,
					usage: totalUsage,
					messages: [...messages],
				};
				const isOverflow = contextOverflowError(ev.error);
				const recoverable = isOverflow || transportRecoverable(ev.error, ev.retryable, ev.providerFailure?.retryable);
				const failed = failure(errorEvent, recoverable, isOverflow ? "context_overflow" : undefined);
				if (!failed.deferred) yield errorEvent;
				return failed;
			}
		}
		streamFinished = true;
	} catch (error) {
		if (error && typeof error === "object" && (error as { isCredentialsError?: boolean }).isCredentialsError) throw error;
		if (runDeadline.signal.aborted || (watchdog.signal.aborted && !opts.request.signal?.aborted)) {
			// Classify our own timeout below, just like an error event.
			streamFinished = true;
		} else if (opts.request.signal?.aborted) {
			// Some providers throw AbortError instead of translating it to an
			// error event. Defer to the same canonical cancellation branch below.
			streamFinished = true;
		} else if (steeringSignal?.aborted) {
			streamFinished = true;
			steeringInterrupted = true;
		} else {
			const message = error instanceof Error ? error.message : String(error);
			const errorEvent: EngineEvent = {
				type: "error",
				error: message,
				usage: totalUsage,
				messages: [...messages, ...(assistantText.length > 0
					? [{ type: "assistant" as const, content: assistantText.value() }]
					: [])],
			};
			const failed = failure(errorEvent, transportRecoverable(message));
			if (!failed.deferred) yield errorEvent;
			return failed;
		}
	} finally {
		disarmWatchdog();
		clearCallTimer();
		clearTimeout(deadlineTimer);
		if (!streamFinished) watchdog.abort();
	}
	if (runDeadline.signal.aborted) {
		yield { type: "error", error: `time limit (${opts.maxMs}ms) exceeded`, usage: totalUsage, messages: [...messages] };
		return { kind: "failure" };
	}
	if (opts.request.signal?.aborted) {
		yield { type: "error", error: "Request was aborted.", usage: totalUsage, messages: [...messages] };
		return { kind: "failure" };
	}
	if (callTimedOut) {
		// The absolute call timer fired: the provider stayed alive past
		// PROVIDER_CALL_TIMEOUT_MS. A post-tool caller may defer this one
		// terminal frame long enough to reconcile committed tool results.
		const errorEvent: EngineEvent = {
			type: "error",
			error: `provider call timeout: no completion within ${PROVIDER_CALL_TIMEOUT_MS / 1000}s absolute cap (raise SVELKA_PROVIDER_CALL_TIMEOUT_MS to allow more)`,
			usage: totalUsage,
			messages: [...messages],
		};
		const failed = failure(errorEvent, true);
		if (!failed.deferred) yield errorEvent;
		return failed;
	}
	if (streamStalled) {
		yield emitLifecycle("provider_wait", { status: "stalled", reason: "provider_stalled", attempt: attemptMetadata });
		// A post-tool caller may reconcile a silent transport stall instead of
		// immediately terminalizing the whole execution.
		const errorEvent: EngineEvent = {
			type: "error",
			error: `stream stalled: no provider events for ${STALL_TIMEOUT_MS / 1000}s (hung connection)`,
			usage: totalUsage,
			messages: [...messages],
		};
		const failed = failure(errorEvent, true);
		if (!failed.deferred) yield errorEvent;
		return failed;
	}
	if (
		steeringSignal?.aborted &&
		!opts.request.signal?.aborted &&
		!watchdog.signal.aborted
	) {
		steeringInterrupted = true;
	}

	// Our watchdog fired (reached here via the error-arm break above, or via
	// a provider that ends the stream gracefully on abort).
	//   thinking cap  → salvage any text/tools produced before the spiral;
	//                   if nothing was, surface a clear cap error rather than
	//                   a silent empty turn (never hide a runaway).
	//   timeout       → hard error (model reasoned with zero output too long).
	if (watchdog.signal.aborted) {
		if (reasoningLoopDetected) {
			const errorEvent: EngineEvent = {
				type: "error",
				error: `reasoning loop detected during streaming: the model repeated the same reasoning sentence ${reasoningLoopDetected.count} times; provider attempt aborted before completion`,
				usage: totalUsage,
				messages: [...messages],
			};
			const failed = failure(errorEvent, true, "reasoning_loop");
			if (!failed.deferred) yield errorEvent;
			return failed;
		}
		if (thinkingCapped) {
			if (assistantText.value().trim() === "" && pendingCalls.length === 0) {
				yield {
					type: "error",
					error: `thinking token cap (${MAX_THINKING_TOKENS}) exceeded; reasoning aborted with no output (raise SVELKA_MAX_THINKING_TOKENS to allow more)`,
					usage: totalUsage,
				};
				return { kind: "failure" };
			}
			// else: fall through and record the salvaged text + tool calls.
		} else {
			yield {
				type: "error",
				error: `thinking timeout (${THINKING_TIMEOUT_MS}ms of continuous reasoning without output)`,
				usage: totalUsage,
			};
			return { kind: "failure" };
		}
	}

	// EOF and token/filter truncation are incomplete responses, even when
	// partial text or tool arguments arrived. Never execute those calls.
	if (
		!streamStalled &&
		!watchdog.signal.aborted &&
		!steeringInterrupted &&
		(stopReason === undefined || ["length", "max_tokens", "content_filter"].includes(stopReason))
	) {
		// Length truncation with recoverable text: salvage the partial text
		// but DROP any tool calls — half-built arguments must never execute
		// (the engine steers a continuation pass, and the model re-issues a
		// complete call there if needed). content_filter stays a hard error.
		//
		// A truncation with NO text is not an empty answer, it is an exhausted
		// output budget: a reasoning model can spend every completion token on
		// its thinking channel and stop with content="" and finish_reason=length.
		// Return it flagged so the engine grows the budget on the retry instead
		// of re-sending the identical request into the identical wall.
		if (
			(stopReason === "length" || stopReason === "max_tokens") &&
			(assistantText.value().trim().length > 0 || pendingCalls.length === 0)
		) {
			const salvaged = assistantText.value();
			return {
				kind: "response",
				text: salvaged, toolCalls: [],
				leadThinking, reasoning: postToolThinking,
				stopReason, endTurn, thinkingCapped,
				truncatedByBudget: salvaged.trim().length === 0,
				usage: totalUsage, contextTokens: lastInput,
			};
		}
		const errorEvent: EngineEvent = {
			type: "error",
			error: stopReason === undefined
				? "provider stream ended without a stop reason (incomplete response)"
				: `provider response incomplete: ${stopReason}`,
			usage: totalUsage,
			messages: [...messages, ...(assistantText.length > 0
				? [{ type: "assistant" as const, content: assistantText.value() }]
					: [])],
		};
		const failed = failure(errorEvent, stopReason === undefined);
		if (!failed.deferred) yield errorEvent;
		return failed;
	}

	return {
		kind: steeringInterrupted ? "steered" : "response",
		text: assistantText.value(), toolCalls: steeringInterrupted ? [] : pendingCalls,
		leadThinking: leadThinking.slice(0, MAX_THINKING_TOKENS), reasoning: postToolThinking,
		leadThinkingSignature: leadThinkingSignature || undefined,
		stopReason, endTurn, thinkingCapped, usage: totalUsage, contextTokens: lastInput,
	};
}

function yieldToUi(): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, 0));
}

/** Freeze environment limits once per run, including all subsequent attempts. */
export function readProviderAttemptLimits() {
	// Legacy reasoning watchdog. Disabled by default: provider inactivity is owned
	// exclusively by withStallGuard, avoiding competing timers that misclassify a
	// silent socket as a thinking timeout. Explicit env override remains supported
	// for diagnostics/backward compatibility.
	const _thinkingRaw = process.env.SVELKA_THINKING_TIMEOUT_MS;
	const THINKING_TIMEOUT_MS =
		_thinkingRaw === undefined || _thinkingRaw === ""
			? 0
			: Number(_thinkingRaw) || 0;
	// Stream-stall guard: a provider socket that has not emitted ANY event (no
	// text, thinking, or tool call) for this long is treated as hung and the
	// stream is aborted so the turn falls through instead of freezing the UI
	// forever. Unlike THINKING_TIMEOUT_MS (thinking-only, default off) this stops
	// even a completely silent connection (seen: 3.3MB unacked send-q, zero
	// recv, 40+ min). Rearmed on EVERY event, so slow-but-alive streams and long
	// model thinking are never reaped. env: SVELKA_STREAM_STALL_TIMEOUT_MS.
	const STALL_TIMEOUT_MS =
		Number(process.env.SVELKA_STREAM_STALL_TIMEOUT_MS) || 180_000;
	// Optional absolute wall-clock cap per provider call. Disabled by default:
	// active provider events are proof of liveness and must not be killed merely
	// because an extended-reasoning model crossed an arbitrary wall-clock mark.
	// Silent sockets are bounded by STALL_TIMEOUT_MS; repeated reasoning is bounded
	// by the loop detector and MAX_THINKING_TOKENS. Set the env explicitly when an
	// operator wants an additional hard deadline.
	const _providerCallRaw = process.env.SVELKA_PROVIDER_CALL_TIMEOUT_MS;
	const PROVIDER_CALL_TIMEOUT_MS =
		_providerCallRaw === undefined || _providerCallRaw === ""
			? 0
			: Math.max(0, Number(_providerCallRaw) || 0);
	// Hard cap on thinking tokens per provider call. DeepSeek extended
	// thinking can loop for 400K+ tokens (seen: 435K in 6 min). Once the
	// model hits this limit the stream is aborted so the turn falls through
	// to whatever text/tools were accumulated before the cap.
	// env override: SVELKA_MAX_THINKING_TOKENS (default 65536).
	const MAX_THINKING_TOKENS =
		Number(process.env.SVELKA_MAX_THINKING_TOKENS) || 65536;

	return { THINKING_TIMEOUT_MS, STALL_TIMEOUT_MS, PROVIDER_CALL_TIMEOUT_MS, MAX_THINKING_TOKENS };
}
