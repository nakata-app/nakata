// Retry provider decorator for Svelka.
// Adapts to Svelka's LLMProvider interface and CompletionEvent shape.
//
// Usage:
//   import { withRetry } from "./retry.ts";
//   const provider = withRetry(new OpenAIProvider(config), { maxRetries: 3 });
//   // then pass provider to runAgent(...)

import type { CompletionEvent, CompletionRequest } from "../types/core.ts";
import type { LLMProvider } from "../provider/provider.ts";
import { randomUUID } from "node:crypto";
import type { ProviderAttemptEvent } from "./lifecycle.ts";
import { parseRetryAfterMs } from "./provider-health.ts";

export interface RetryOptions {
	/** Maximum number of retry attempts after the first failure. Default: 3. */
	maxRetries?: number;
	/** Base delay for exponential backoff in ms. Default: 500. */
	baseDelayMs?: number;
	/** Maximum backoff delay in ms (before honoring Retry-After). Default: 30000. */
	maxDelayMs?: number;
	/** Runtime observability only. This callback never decides completion. */
	onAttemptEvent?: (event: ProviderAttemptEvent) => void;
}

type ResolvedRetryOptions = Required<Omit<RetryOptions, "onAttemptEvent">> & {
	onAttemptEvent?: (event: ProviderAttemptEvent) => void;
};

// ── Internal helpers (self-contained; no external dep) ────────────────────────

const RATE_LIMIT_BASE_WAIT_MS = 10_000;
/** Extra retries reserved for transient 429 windows. These do not apply to
 * billing/credit caps, which fail fast below. */
const RATE_LIMIT_EXTRA_RETRIES = 3;
/** 429 payloads that require a billing/account action rather than a cooldown. */
const PERMANENT_429 = /monthly usage limit|upgrade or add usage credits|insufficient balance|add credits|billing/i;
/** Longest server-stated cooldown worth waiting out; longer reads as a hard cap. */
const RATE_LIMIT_MAX_WAIT_MS = 5 * 60_000;
/** Extra retries for a saturated model (HTTP 503/529) so the total wait covers
 * more than one saturation window instead of collapsing to a single probe. */
const CAPACITY_EXTRA_RETRIES = 2;
/** One measured saturation window before re-probing a busy model. */
const CAPACITY_WAIT_MS = 5_000;

/** Retry budget for a failed attempt, widened for cooldown-style statuses. */
function retryBudgetFor(maxRetries: number, status?: number): number {
	if (status === 429) return maxRetries + RATE_LIMIT_EXTRA_RETRIES;
	if (status === 503 || status === 529) return maxRetries + CAPACITY_EXTRA_RETRIES;
	return maxRetries;
}

/** Reuse the provider-health parser for all provider-reported cooldown formats. */
export function retryDelayFromMessage(text: string | undefined, now: number = Date.now()): number | undefined {
	if (!text) return undefined;
	// Gemini RetryInfo is structured but often embedded in an error message.
	const retryInfo = text.match(/"retryDelay"\s*:\s*"([^"]+)"/i);
	if (retryInfo) {
		const stated = parseRetryAfterMs(`retry after ${retryInfo[1]}`, now);
		if (stated !== undefined && stated > 0) return Math.ceil(stated);
	}
	// A zero/invalid RetryInfo must not hide a positive human-readable delay.
	const stated = parseRetryAfterMs(text, now);
	return stated !== undefined && stated > 0 ? Math.ceil(stated) : undefined;
}

/**
 * Full-jitter exponential backoff. attempt is 0-based (0 = first retry).
 * If the error event carries a finite retryAfterMs, honour the server's minimum.
 */
export function computeDelay(
	attempt: number,
	baseMs: number,
	maxMs: number,
	retryAfterMs?: number,
	emptyStreamScale = 1,
	status?: number,
): number {
	if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
		return retryAfterMs;
	}
	if (status === 429) {
		// Keep Nakata interactive on inferred rate-limit windows: retry after at most 10s.
		// Explicit provider Retry-After values are still honoured above, and zero-delay
		// tests/benchmarks retain their deterministic fast path.
		return baseMs === 0 ? 0 : RATE_LIMIT_BASE_WAIT_MS;
	}
	if (status === 503 || status === 529) {
		// Capacity, not a hiccup. evren answers "Model şu anda dolu" as a 503 in
		// roughly 5.3s and stays saturated for that whole window (measured
		// 5 of 6 requests on 2026-10-31), so a jittered [0, 500ms] retry lands
		// inside the saturation and burns the budget in about a second before
		// surfacing an error the model would have answered moments later.
		// Wait out one saturation window instead; baseMs 0 stays the fast path
		// for tests and benchmarks, and maxDelayMs stays the ceiling callers set.
		return baseMs === 0 ? 0 : Math.min(CAPACITY_WAIT_MS, maxMs);
	}
	const scaled = baseMs * emptyStreamScale;
	const exp = scaled * 2 ** attempt;
	const capped = Math.min(exp, maxMs);
	// Full jitter: random value in [0, capped]
	return Math.round(Math.random() * capped);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (ms <= 0 || signal?.aborted) return Promise.resolve();
	return new Promise((resolve) => {
		const finish = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", finish);
			resolve();
		};
		const timer = setTimeout(finish, ms);
		signal?.addEventListener("abort", finish, { once: true });
	});
}

/**
 * Whether an error event from the provider is worth retrying.
 * 429 and 5xx (including 529 overloaded) are retryable.
 * Other 4xx and non-HTTP errors are not.
 */
function isRetryableEvent(event: CompletionEvent & { type: "error" }): boolean {
	// A fallback orchestrator may already have tried every provider/model in its
	// chain. That terminal decision outranks adapter-level heuristics below;
	// replaying the outer wrapper would simply run the entire exhausted chain
	// again (notably 429 -> fallback -> OpenRouter SSE JSON error loops).
	if (event.retryExhausted) return false;
	if (event.status === 429) {
		// An explicit message cooldown is authoritative, including Gemini's
		// free-tier "billing details" message with a short retry window.
		const stated = retryDelayFromMessage(event.error);
		if (stated !== undefined) return stated <= RATE_LIMIT_MAX_WAIT_MS;
		// Only treat a long structured wait as a permanent cap when the body
		// actually indicates a billing/quota issue. Otherwise keep publishing
		// long Retry-After waits so callers can cancel without a new request.
		if (PERMANENT_429.test(event.error ?? "")) {
			const structured = typeof event.retryAfterMs === "number" &&
				Number.isFinite(event.retryAfterMs) && event.retryAfterMs > 0
				? event.retryAfterMs : undefined;
			return structured !== undefined && structured <= RATE_LIMIT_MAX_WAIT_MS;
		}
	}
	// Some OpenAI-compatible SDKs surface an overloaded/empty completion as a
	// generic non-HTTP error and even stamp retryable=false because there is no
	// status code. Nothing was produced, so replay is safe and this exact class
	// is transient in practice. Override only this narrow empty-response shape.
	if (/provider returned an empty response|returned empty output|no usable output/i.test(event.error ?? "")) return true;
	// OpenRouter/OpenAI-compatible gateways can start an HTTP 200 SSE response and
	// inject a JSON error frame only after the stream is already open. The SDK
	// surfaces that as a status-less parser/stream error and the adapter therefore
	// cannot classify it from HTTP status. With zero committed output, replay is
	// safe; the streaming guard below still forbids retries after visible text/tool calls.
	if (/json error injected into sse stream|openrouter mid-stream error|stream terminated with error status but no error details provided/i.test(event.error ?? "")) return true;
	// An explicit provider classification is authoritative. Adapters can know
	// more than the generic HTTP fallback (for example, a non-retryable 503 or
	// a retryable 400 gateway condition). Only infer from status when omitted.
	if (typeof event.status === "number") {
		if (typeof event.retryable === "boolean") return event.retryable;
		return event.status === 429 || event.status >= 500;
	}
	// No HTTP status means the request failed outside a classifiable response
	// (socket/SSE/parser/gateway interruption). With zero committed output the
	// replay guard above makes a retry safe; do not let adapter uncertainty
	// collapse into a terminal failure.
	return true;
}

/**
 * Whether a thrown error (from an await on complete()) is worth retrying.
 * network errors / ECONNRESET etc. are retryable; 4xx (non-429) are not.
 */
const RETRYABLE_MSG =
	/\b429\b|too many requests|econnreset|etimedout|timeout|fetch failed|network error|socket hang up|socket connection was closed|connection was closed|closed unexpectedly|overloaded|rate.?limit|stream closed|json error injected into sse stream|openrouter mid-stream error|stream terminated with error status but no error details provided|provider returned an empty response|returned empty output|no usable output/i;

/** Transport stacks often expose a stable machine code while keeping the human
 * message generic ("request failed"). Use the code as first-class retry evidence
 * instead of depending on English message text. Deliberately omit DNS-not-found,
 * TLS/certificate and auth errors: those are usually configuration failures, not
 * transient transport loss. */
const RETRYABLE_TRANSPORT_CODES = new Set([
	"ECONNRESET",
	"ETIMEDOUT",
	"EAI_AGAIN",
	"ECONNREFUSED",
	"EPIPE",
	"ENETUNREACH",
	"EHOSTUNREACH",
	"ERR_SOCKET_CLOSED",
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_BODY_TIMEOUT",
	"UND_ERR_SOCKET",
]);

/** Extract a cooldown-relevant HTTP status even when an SDK omits .status. */
export function statusFromThrow(err: unknown): number | undefined {
	const e = err !== null && typeof err === "object"
		? err as { status?: unknown; statusCode?: unknown; message?: unknown }
		: undefined;
	for (const candidate of [e?.status, e?.statusCode]) {
		if (typeof candidate === "number" && Number.isInteger(candidate) && candidate >= 100 && candidate <= 599) {
			return candidate;
		}
	}
	const message = typeof e?.message === "string" ? e.message : String(err);
	const explicit = message.match(/\b(?:http\s+|status(?:\s+code)?[:\s]+)?(429|502|503|504|529)\b/i);
	if (explicit) return Number(explicit[1]);
	if (/\brate[\s_-]?limit|too many requests\b/i.test(message)) return 429;
	if (/\bmodel şu anda dolu|overloaded\b/i.test(message)) return 503;
	return undefined;
}

/** Read header milliseconds/seconds/dates before falling back to body hints. */
export function retryAfterFromThrow(err: unknown, now: number = Date.now()): number | undefined {
	const e = err !== null && typeof err === "object"
		? err as { headers?: unknown; retryAfterMs?: unknown; message?: unknown }
		: undefined;
	const headers = e?.headers;
	const readHeader = (name: string): string | undefined => {
		if (!headers || typeof headers !== "object") return undefined;
		const getter = (headers as { get?: unknown }).get;
		const value = typeof getter === "function"
			? getter.call(headers, name) as unknown
			: Object.entries(headers as Record<string, unknown>)
				.find(([key]) => key.toLowerCase() === name)?.[1];
		return typeof value === "string" || typeof value === "number" ? String(value).trim() : undefined;
	};
	for (const [name, milliseconds] of [
		["retry-after-ms", true],
		["retry-after", false],
		["x-ratelimit-reset-after", false],
	] as const) {
		const raw = readHeader(name);
		if (!raw) continue;
		const numeric = Number(raw);
		const stated = Number.isFinite(numeric)
			? numeric * (milliseconds ? 1 : 1000)
			: parseRetryAfterMs(`retry-after: ${raw}`, now);
		if (stated !== undefined && Number.isFinite(stated) && stated > 0) return Math.ceil(stated);
	}
	if (typeof e?.retryAfterMs === "number" && Number.isFinite(e.retryAfterMs) && e.retryAfterMs > 0) {
		return Math.ceil(e.retryAfterMs);
	}
	return retryDelayFromMessage(typeof e?.message === "string" ? e.message : String(err), now);
}

function isRetryableThrow(err: unknown): boolean {
	const e = err !== null && typeof err === "object"
		? err as { code?: string; message?: string; retryable?: boolean }
		: undefined;
	const message = typeof e?.message === "string" ? e.message : String(err);
	const status = statusFromThrow(err);
	if (status === 429) {
		// Match streaming events: message cooldowns are checked first, and
		// header/structured durations only trigger fast-fail for permanent caps.
		const stated = retryDelayFromMessage(message);
		if (stated !== undefined) return stated <= RATE_LIMIT_MAX_WAIT_MS;
		if (PERMANENT_429.test(message)) {
			const structured = retryAfterFromThrow(err);
			return structured !== undefined && structured <= RATE_LIMIT_MAX_WAIT_MS;
		}
	}
	if (typeof e?.retryable === "boolean") return e.retryable;
	if (status !== undefined) return status === 429 || status >= 500;
	const code = typeof e?.code === "string" ? e.code.toUpperCase() : "";
	if (RETRYABLE_TRANSPORT_CODES.has(code)) return true;
	return RETRYABLE_MSG.test(message);
}

// ── Provider decorator ────────────────────────────────────────────────────────

class RetryProvider implements LLMProvider {
	readonly type: LLMProvider["type"];
	readonly model: string;

	private readonly inner: LLMProvider;
	private readonly maxRetries: number;
	private readonly baseDelayMs: number;
	private readonly maxDelayMs: number;
	private readonly onAttemptEvent?: (event: ProviderAttemptEvent) => void;

	constructor(inner: LLMProvider, opts: ResolvedRetryOptions) {
		this.inner = inner;
		this.type = inner.type;
		this.model = inner.model;
		this.maxRetries = opts.maxRetries;
		this.baseDelayMs = opts.baseDelayMs;
		this.maxDelayMs = opts.maxDelayMs;
		this.onAttemptEvent = opts.onAttemptEvent;
	}

	/**
	 * Streaming completion with retry.
	 *
	 * STREAMING SAFETY: once ANY non-error event (text/thinking/tool_call/done)
	 * has been yielded to the caller, we CANNOT retry, that would duplicate
	 * output. If a retryable error arrives AFTER content was already yielded,
	 * pass it through as-is.
	 *
	 * Only retry when the error arrives with ZERO content yielded this attempt
	 * (clean failure: 429 at connection time, network reset before first byte, etc.).
	 */
	async *complete(request: CompletionRequest): AsyncGenerator<CompletionEvent> {
		let attempt = 0;
		// Track whether we have yielded any content to the outer caller.
		// Once true, we can never retry (would duplicate).
		let yieldedToCallerAlready = false;

		while (true) {
			if (request.signal?.aborted) {
				yield { type: "error", error: `${this.type}/${this.model}: request aborted`, retryable: false };
				return;
			}
			// Track whether this specific attempt yielded any non-error event.
			let yieldedThisAttempt = false;
			let lastErrorEvent: (CompletionEvent & { type: "error" }) | undefined;
			const attemptId = `retry-${attempt}-${randomUUID()}`;
			this.onAttemptEvent?.({ kind: "attempt_started", attemptId, attemptNumber: attempt, provider: this.type });

			try {
				for await (const event of this.inner.complete(request)) {
					if (event.type === "retry_wait") { yield event; continue; }
					if (event.type === "error") {
						lastErrorEvent = event as CompletionEvent & { type: "error" };
						// If content was already yielded this attempt → can't retry; pass through.
						if (yieldedThisAttempt || yieldedToCallerAlready) {
							this.onAttemptEvent?.({ kind: "attempt_abandoned", attemptId, attemptNumber: attempt, provider: this.type, reason: "partial_stream_error" });
							yield event;
							return;
						}
						// Clean failure (no content yet): decide whether to retry below.
						break;
					} else {
						this.onAttemptEvent?.({
							kind: event.type === "done" ? "attempt_succeeded" : "first_event",
							attemptId,
							attemptNumber: attempt,
							provider: this.type,
						});
						// A reasoning model can spend minutes emitting ONLY thinking
						// before its first visible token. Thinking (and progress
						// metadata) commits nothing the user can see, so a transport
						// reset mid-reasoning must still be retryable — the retry
						// replays the whole turn with nothing duplicated. Only real
						// output (text/tool_call) or a completion closes the retry
						// window.
						yield event;
						if (
							event.type === "text" ||
							event.type === "tool_call" ||
							event.type === "done"
						) {
							yieldedThisAttempt = true;
							yieldedToCallerAlready = true;
						}
						// If it's a 'done' event, we're finished successfully.
						if (event.type === "done") return;
					}
				}
			} catch (err: unknown) {
				// Missing credentials are configuration state, not a transport failure.
				// Preserve the typed error for the host so it can render the onboarding
				// message directly; converting it to a provider error caused pointless
				// retries and then ran the message through the system-prompt leak guard.
				if (err && typeof err === "object" && (err as { isCredentialsError?: boolean }).isCredentialsError) throw err;
				// Thrown error (e.g. network before first byte, iterator throw).
				if (yieldedThisAttempt || yieldedToCallerAlready) {
					this.onAttemptEvent?.({ kind: "attempt_abandoned", attemptId, attemptNumber: attempt, provider: this.type, reason: "partial_stream_error" });
					// Content already out, cannot retry; surface as error event.
					yield {
						type: "error",
						error: `${this.type}/${this.model}: ${err instanceof Error ? err.message : String(err)}`,
						retryable: false,
					};
					return;
				}
				// Clean failure: classify as a synthetic error event and fall through.
				lastErrorEvent = {
					type: "error",
					status: statusFromThrow(err),
					error: `${this.type}/${this.model}: ${err instanceof Error ? err.message : String(err)}`,
					retryable: isRetryableThrow(err),
					retryAfterMs: retryAfterFromThrow(err),
				};
			}

			if (lastErrorEvent === undefined) {
				if (yieldedThisAttempt) {
					// Content was yielded and then the inner stream ended WITHOUT a done
					// or error frame (e.g. an Anthropic-compat endpoint that closes after
					// text/thinking deltas but before message_delta). The response is
					// already out to the caller, so retrying would re-stream and DUPLICATE
					// the whole turn (double assistant text, double tool_call → tools run
					// twice). Let the stream end propagate: the engine salvages the
					// accumulated text/tool calls and emits its own done (engine.ts:290).
					return;
				}
				// The inner stream closed with ZERO events (no content, no done, no
				// error). Returning silently would look like a clean success to the
				// engine and produce a spurious 'done'. This is safe to retry because
				// nothing was yielded to the caller, so there is no duplicate-output risk.
				lastErrorEvent = {
					type: "error",
					error: "provider stream closed with no events",
					retryable: true,
				};
			}

			const retryable = isRetryableEvent(lastErrorEvent);
			const retryBudget = retryBudgetFor(this.maxRetries, lastErrorEvent.status);
			if (!retryable || attempt >= retryBudget) {
				this.onAttemptEvent?.({ kind: "attempt_failed", attemptId, attemptNumber: attempt, provider: this.type, reason: lastErrorEvent.error });
				// This wrapper made a terminal retry decision. Do not leak a stale
				// provider retryable=true flag to outer orchestration layers.
				yield { ...lastErrorEvent, retryable: false };
				return;
			}

			// Compute backoff and wait. Empty-stream errors (provider returned no
			// content at all, likely overloaded or down) get a 6x base delay so the
			// retry throttle is materially wider than a transient network hiccup.
			const emptyStream = lastErrorEvent.error?.includes(
				"stream closed with no events",
			);
			const delay = computeDelay(
				attempt,
				this.baseDelayMs,
				this.maxDelayMs,
				lastErrorEvent.retryAfterMs ?? retryDelayFromMessage(lastErrorEvent.error),
				emptyStream ? 6 : 1,
				lastErrorEvent.status,
			);
			this.onAttemptEvent?.({ kind: "retry", attemptId, attemptNumber: attempt, provider: this.type, reason: lastErrorEvent.error });
			// Progress is transport metadata, never assistant content. Short waits
			// keep cancellation responsive and prevent a valid cooldown looking hung.
			const retryAt = Date.now() + delay;
			while (!request.signal?.aborted && Date.now() < retryAt) {
				const remaining = retryAt - Date.now();
				yield { type: "retry_wait", retryAfterMs: remaining, status: lastErrorEvent.status };
				await sleep(Math.min(1_000, remaining), request.signal);
			}
			if (delay > 0 && !request.signal?.aborted) yield { type: "retry_wait", retryAfterMs: 0, status: lastErrorEvent.status };
			if (request.signal?.aborted) return;

			attempt++;
			// Loop: next iteration resets yieldedThisAttempt and calls inner again.
		}
	}

	/**
	 * Non-streaming completion with retry.
	 * No stream-dup concern: if it throws, we can safely re-call.
	 */
	async completeSync(request: CompletionRequest): Promise<string> {
		let attempt = 0;
		while (true) {
			request.signal?.throwIfAborted();
			try {
				return await this.inner.completeSync(request);
			} catch (err: unknown) {
				const status = statusFromThrow(err);
				const retryBudget = retryBudgetFor(this.maxRetries, status);
				if (!isRetryableThrow(err) || attempt >= retryBudget) throw err;
				const emptyStream = err !== null && typeof err === "object" &&
					typeof (err as { message?: unknown }).message === "string" &&
					(err as { message: string }).message.includes("stream closed");
				const delay = computeDelay(
					attempt,
					this.baseDelayMs,
					this.maxDelayMs,
					retryAfterFromThrow(err),
					emptyStream ? 6 : 1,
					status,
				);
				const retryAt = Date.now() + delay;
				while (!request.signal?.aborted && Date.now() < retryAt) {
					await sleep(Math.min(1_000, retryAt - Date.now()), request.signal);
				}
				request.signal?.throwIfAborted();
				attempt++;
			}
		}
	}

	healthCheck(): Promise<boolean> {
		return this.inner.healthCheck();
	}

	listModels(): Promise<string[]> {
		return this.inner.listModels();
	}
}

/**
 * Wraps an LLMProvider with retry logic for transient failures.
 *
 * @example
 * const provider = withRetry(new OpenAIProvider(config), { maxRetries: 3 });
 * // Pass directly to runAgent({ provider, ... })
 */
export function withRetry(
	inner: LLMProvider,
	opts?: RetryOptions,
): LLMProvider {
	const resolved: ResolvedRetryOptions = {
		maxRetries: opts?.maxRetries ?? 3,
		baseDelayMs: opts?.baseDelayMs ?? 500,
		maxDelayMs: opts?.maxDelayMs ?? 30_000,
		onAttemptEvent: opts?.onAttemptEvent,
	};
	return new RetryProvider(inner, resolved);
}
