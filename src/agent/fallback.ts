// Multi-provider fallback decorator for Svelka. A single failing provider no
// longer ends the turn. Given an ordered list of providers, withFallback tries
// the first; if it fails CLEANLY (errors before yielding any content this
// attempt), it advances to the next, and so on.
//
// STREAMING SAFETY (same rule as retry.ts): once ANY non-error event has been
// yielded to the caller, we can NEVER switch providers, that would duplicate or
// splice output. A failure after content has streamed is passed through as-is.
//
// Composition: this wraps the WHOLE chain; per-provider retry stays inside each
// provider (the query orchestrator still applies withRetry on top, which simply
// re-drives the chain on a retryable terminal error). With a one-element list it
// returns that provider unchanged, so the no-fallback path is byte-identical.

import { randomUUID } from "node:crypto";
import type { CompletionEvent, CompletionRequest } from "../types/core.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { ProviderAttemptEvent } from "./lifecycle.ts";

export interface FallbackOptions {
	onAttemptEvent?: (event: ProviderAttemptEvent) => void;
}

// The head of the message is the EARLIEST failure, because that is the root
// cause an operator can act on; the rest are kept as context so a later
// unrelated error (a bad reserve key answering 401 after a 429 quota key)
// never reads as the whole story.
function describeChainFailure(earlierFailures: string[], lastFailure: string): string {
	const chain = [...new Set([...earlierFailures, lastFailure].map((s) => s.trim()).filter(Boolean))];
	if (chain.length <= 1) return chain[0] ?? lastFailure;
	return `${chain[0]} (fallback chain: ${chain.join("; ")})`;
}

function withRuntimeProvenance(
	event: CompletionEvent,
	provider: LLMProvider,
): CompletionEvent {
	if (event.type !== "tool_call" || !event.toolCall) return event;
	return {
		...event,
		toolCall: {
			...event.toolCall,
			runtimeModel: provider.model,
			runtimeProvider: provider.type,
		},
	};
}

class FallbackProvider implements LLMProvider {
	readonly type: LLMProvider["type"];
	readonly model: string;
	private readonly chain: LLMProvider[];
	private readonly onAttemptEvent?: (event: ProviderAttemptEvent) => void;
	/** Provider/model that produced output on the most recent complete() call.
	 *  `model`/`type` above are always the chain's PRIMARY, so cost accounting
	 *  reading them after a fallback would bill the failed primary. */
	private served?: { model: string; type: LLMProvider["type"] };

	/** Model that actually answered the last call; undefined when nothing streamed. */
	get servingModel(): string | undefined {
		return this.served?.model;
	}

	/** Provider that actually answered the last call. */
	get servingProvider(): LLMProvider["type"] | undefined {
		return this.served?.type;
	}

	constructor(chain: LLMProvider[], opts?: FallbackOptions) {
		if (chain.length === 0)
			throw new Error("withFallback: empty provider chain");
		this.chain = chain;
		this.onAttemptEvent = opts?.onAttemptEvent;
		this.type = chain[0].type;
		this.model = chain[0].model;
	}

	async *complete(request: CompletionRequest): AsyncGenerator<CompletionEvent> {
		// Once anything has streamed out, provider switching is off the table.
		let yieldedToCaller = false;
		// Reasons from providers that already failed. Surfacing only the last one
		// hides the real cause (a 429 quota key followed by a 401 reserve key reads
		// as a bogus "401 Unauthorized"), so every reason travels with the error.
		const attemptFailures: string[] = [];
		this.served = undefined;

		for (let i = 0; i < this.chain.length; i++) {
			// Respect cancellation: once aborted, do not start another provider. The
			// per-provider stream handles an abort mid-flight; this stops the chain
			// from quietly trying every fallback after the user hit Esc.
			if (request.signal?.aborted) {
				yield {
					type: "error",
					error: "Request was aborted. [src: fallback]",
					retryable: false,
				};
				return;
			}
			const provider = this.chain[i];
			const isLast = i === this.chain.length - 1;
			const attemptId = `fallback-${i}-${randomUUID()}`;
			this.onAttemptEvent?.({ kind: "attempt_started", attemptId, attemptNumber: i, provider: provider.type, providerIndex: i });
			let yieldedThisProvider = false;
			let cleanError: (CompletionEvent & { type: "error" }) | undefined;

			try {
				// Each fallback is a separately configured model/provider. The engine's
				// request carries the primary model, so forwarding it unchanged would
				// send that slug to every fallback endpoint (for example an OpenRouter
				// `nvidia/...` id to Ollama). Pin each attempt to that provider's model.
				const attemptRequest =
					request.model === provider.model
						? request
						: { ...request, model: provider.model };
				for await (const event of provider.complete(attemptRequest)) {
					// Waiting metadata does not commit any model output, so a clean
					// failure can still fall back after its retry budget is exhausted.
					if (event.type === "retry_wait") { yield event; continue; }
					if (
						event.type === "error" &&
						!yieldedThisProvider &&
						!yieldedToCaller
					) {
						// Clean failure: no content from this provider yet. Capture it and
						// fall through to try the next provider in the chain.
						cleanError = event as CompletionEvent & { type: "error" };
						break;
					}
					// Only real output commits this provider. A reasoning model can
					// stream thinking (and progress metadata) for minutes before its
					// first visible token; a transport reset during that window
					// duplicates nothing if the next provider in the chain takes over.
					const commits = event.type === "text" || event.type === "tool_call";
					yieldedThisProvider = yieldedThisProvider || commits || event.type === "done";
					yieldedToCaller = yieldedToCaller || commits || event.type === "done";
					if (commits || event.type === "done") {
						this.served = { model: provider.model, type: provider.type };
					}
					yield withRuntimeProvenance(event, provider);
					if (event.type === "done") {
						this.onAttemptEvent?.({ kind: "attempt_succeeded", attemptId, attemptNumber: i, provider: provider.type, providerIndex: i });
						return;
					}
					if (event.type === "error") return; // post-content error, already surfaced
				}
			} catch (err: unknown) {
				if (yieldedThisProvider || yieldedToCaller) {
					// Content already streamed, cannot switch; surface as a terminal error.
					yield {
						type: "error",
						error: err instanceof Error ? err.message : String(err),
						retryable: false,
					};
					return;
				}
				cleanError = {
					type: "error",
					error: err instanceof Error ? err.message : String(err),
					retryable: true,
				};
			}

			// An in-flight cancellation before any committed output is terminal:
			// do not record a fallback or start the next provider.
			if (request.signal?.aborted && !yieldedThisProvider && !yieldedToCaller) {
				yield {
					type: "error",
					error: "Request was aborted. [src: fallback]",
					retryable: false,
				};
				return;
			}

			// Content streamed from this provider but the stream ended WITHOUT a done
			// or error frame (the same Anthropic-compat close-early case handled in
			// retry.ts). We already committed to this provider and streamed partial
			// content, so we must NOT switch to the next provider (would splice two
			// answers together) nor synthesize an exhausted-chain error (would discard
			// a near-complete turn). Let the stream end propagate: the engine salvages
			// the accumulated text/tool calls and emits its own done.
			if (yieldedThisProvider) return;

			// Clean failure on this provider. If it was the last, surface the error;
			// otherwise loop to the next provider. An empty stream (no events at all)
			// is treated as a clean failure too, so it falls through rather than
			// looking like a silent success.
			if (!isLast) {
				attemptFailures.push(cleanError?.error ?? "clean_failure");
				this.onAttemptEvent?.({ kind: "fallback", attemptId, attemptNumber: i, provider: provider.type, providerIndex: i, reason: cleanError?.error ?? "clean_failure" });
			}
			if (isLast) {
				this.onAttemptEvent?.({ kind: "attempt_failed", attemptId, attemptNumber: i, provider: provider.type, providerIndex: i, reason: cleanError?.error ?? "empty_stream" });
				// Force retryable=false so an outer withRetry
				// does not re-drive every provider AGAIN (each already had its turn).
				// FallbackProvider only ever wraps a chain of 2+ (withFallback returns a
				// single provider unwrapped), so there is no single-provider case here;
				// the previous `cleanError.retryable ?? single` was dead (providers
				// always set retryable explicitly) and leaked retryable=true, amplifying
				// one failed turn into a full chain re-drive up to maxRetries times.
				yield cleanError
					? { ...cleanError, error: describeChainFailure(attemptFailures, cleanError.error ?? "clean failure"), retryable: false, retryExhausted: true }
					: {
							type: "error",
							error: describeChainFailure(attemptFailures, "all providers exhausted with no events"),
							retryable: false,
							retryExhausted: true,
						};
				return;
			}
			// else: advance to the next provider (cleanError discarded, next try).
		}
	}

	async completeSync(request: CompletionRequest): Promise<string> {
		this.served = undefined;
		let lastErr: unknown;
		const attemptFailures: string[] = [];
		for (let i = 0; i < this.chain.length; i++) {
			request.signal?.throwIfAborted();
			const provider = this.chain[i]!;
			const isLast = i === this.chain.length - 1;
			const attemptId = `fallback-${i}-${randomUUID()}`;
			this.onAttemptEvent?.({ kind: "attempt_started", attemptId, attemptNumber: i, provider: provider.type, providerIndex: i });
			try {
				const attemptRequest =
					request.model === provider.model
						? request
						: { ...request, model: provider.model };
				const result = await provider.completeSync(attemptRequest);
				request.signal?.throwIfAborted();
				this.served = { model: provider.model, type: provider.type };
				this.onAttemptEvent?.({ kind: "attempt_succeeded", attemptId, attemptNumber: i, provider: provider.type, providerIndex: i });
				return result;
			} catch (err) {
				// Operator cancellation takes precedence over provider fallback.
				request.signal?.throwIfAborted();
				lastErr = err;
				attemptFailures.push(err instanceof Error ? err.message : String(err));
				this.onAttemptEvent?.({
					kind: isLast ? "attempt_failed" : "fallback",
					attemptId, attemptNumber: i, provider: provider.type, providerIndex: i,
					reason: err instanceof Error ? err.message : String(err),
				});
			}
		}
		if (lastErr instanceof Error && attemptFailures.length <= 1) throw lastErr;
		const finalMessage = describeChainFailure(attemptFailures.slice(0, -1), attemptFailures.at(-1) ?? String(lastErr ?? "all providers failed"));
		throw new Error(finalMessage);
	}

	async healthCheck(): Promise<boolean> {
		for (const provider of this.chain) {
			try {
				if (await provider.healthCheck()) return true;
			} catch {
				// An unhealthy primary must not hide a healthy backup.
			}
		}
		return false;
	}

	async listModels(): Promise<string[]> {
		const models = new Set<string>();
		for (const provider of this.chain) {
			try {
				for (const model of await provider.listModels()) models.add(model);
			} catch {
				// Keep models discovered from other providers.
			}
		}
		return [...models];
	}

}

/**
 * Wrap an ordered provider chain with cross-provider fallback. With a single
 * provider the input is returned unchanged (zero behavioural change on the
 * no-fallback path).
 */
export type FallbackLLMProvider = LLMProvider & {
	/** Model that actually answered the last call; absent on the single-provider path. */
	readonly servingModel?: string;
	/** Provider that actually answered the last call; absent on the single-provider path. */
	readonly servingProvider?: LLMProvider["type"];
};

export function withFallback(chain: LLMProvider[], opts?: FallbackOptions): FallbackLLMProvider {
	if (chain.length === 1) return chain[0];
	return new FallbackProvider(chain, opts);
}