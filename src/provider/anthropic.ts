// Anthropic Messages-API provider (hand-rolled, no SDK dependency).
//
// Why this exists: some models svelka must drive speak the Anthropic wire format,
// not OpenAI chat/completions. The configured MiniMax endpoint is
// `https://api.minimax.io/anthropic` (Anthropic-compatible Messages API), and the
// The Anthropic family is natively Anthropic wire. The OpenAI client cannot reach either
// (it would POST /chat/completions and get 404), so this provider POSTs to
// `${baseUrl}/v1/messages` and parses the SSE stream itself. No @anthropic-ai/sdk
// is added because node_modules is a shared symlink; a hand-rolled fetch keeps the
// dependency surface untouched.
import type {
	CompletionEvent,
	CompletionRequest,
	ConversationMessage,
	ProviderConfig,
	ProviderType,
	ToolCall,
	ToolDefinition,
} from "../types/core.ts";
import type { LLMProvider } from "./provider.ts";
import { sanitizeToolPairing } from "./message-sanitize.ts";
import { recordPromptState, checkCacheBreak, startRequestTiming } from "./cache-guard.ts";
import { normalizeStopReason } from "./stop-reason.ts";
import { collectCompletionText, maxToolArgumentChars } from "./stream-collect.ts";
import { condenseErrorBody } from "./error-body.ts";
import {
	ANTHROPIC_MAX_BREAKPOINTS,
	applyRollingMessageCacheBreakpoints,
	capAnthropicCacheBreakpoints,
} from "./anthropic-cache-breakpoints.ts";
import { createIdleTimedReader } from "./stream-idle-timeout.ts";
import { StreamEventCoalescer } from "./openai-stream.ts";

const ANTHROPIC_VERSION = "2023-06-01";

// ── Wire mapping ──

interface AnthropicTool {
	name: string;
	description: string;
	input_schema: Record<string, unknown>;
}

function toAnthropicTool(tool: ToolDefinition): AnthropicTool {
	return {
		name: tool.name,
		description: tool.description,
		input_schema: tool.parametersJsonSchema,
	};
}

type AnthropicContentBlock =
	| { type: "text"; text: string }
	| {
			type: "image";
			source: { type: "base64"; media_type: string; data: string };
	  }
	| { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
	| { type: "thinking"; thinking: string; signature: string }
	| { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean };

interface AnthropicMessage {
	role: "user" | "assistant";
	content: string | AnthropicContentBlock[];
}

// Map svelka's provider-neutral messages onto Anthropic's message list.
// Rules that differ from OpenAI: there is no inline "system" role (system text is
// a top-level field), tool_result blocks must live INSIDE a user-role message, and
// consecutive tool_results (parallel tool calls in one turn) must be coalesced into
// a single user message; Anthropic rejects a user turn that is split in two.
export function toAnthropicMessages(
	messages: ConversationMessage[],
): AnthropicMessage[] {
	const result: AnthropicMessage[] = [];
	for (const m of messages) {
		switch (m.type) {
			case "system":
				// No inline system role on the Messages API; fold it in as user text so
				// the instruction is still seen rather than silently dropped.
				result.push({ role: "user", content: m.content });
				break;
			case "user":
				if (m.images && m.images.length > 0) {
					// Anthropic carries images as base64 image blocks alongside the text.
					const blocks: AnthropicContentBlock[] = [];
					if (m.content) blocks.push({ type: "text", text: m.content });
					for (const img of m.images) {
						blocks.push({
							type: "image",
							source: { type: "base64", media_type: img.mediaType, data: img.data },
						});
					}
					result.push({ role: "user", content: blocks });
				} else {
					result.push({ role: "user", content: m.content });
				}
				break;
			case "assistant": {
				const blocks: AnthropicContentBlock[] = [];
				// Extended-thinking round-trip: a prior thinking block must be sent
				// back verbatim WITH its signature, or the API rejects the history
				// (and the model loses its reasoning chain across tool turns). Only
				// echo it when the signature was captured — an unsigned thinking
				// block is a guaranteed 400, so it is dropped instead.
				if (m.thinking && m.thinkingSignature) {
					blocks.push({ type: "thinking", thinking: m.thinking, signature: m.thinkingSignature });
				}
				if (m.content) blocks.push({ type: "text", text: m.content });
				for (const tc of m.toolCalls ?? []) {
					blocks.push({
						type: "tool_use",
						id: tc.id,
						name: tc.name,
						input: tc.input,
					});
				}
				// An assistant turn with neither text nor tool calls is invalid; send a
				// single empty-text block so the turn is still well-formed.
				result.push({
					role: "assistant",
					content: blocks.length > 0 ? blocks : [{ type: "text", text: "" }],
				});
				break;
			}
			case "tool_result": {
				const block: AnthropicContentBlock = {
					type: "tool_result",
					tool_use_id: m.toolCallId,
					content: m.content,
					...(m.isError ? { is_error: true } : {}),
				};
				// Coalesce into the previous user message when it is already a
				// tool_result carrier, so parallel-call results land in one user turn.
				const prev = result[result.length - 1];
				if (
					prev &&
					prev.role === "user" &&
					Array.isArray(prev.content) &&
					prev.content[0]?.type === "tool_result"
				) {
					(prev.content as AnthropicContentBlock[]).push(block);
				} else {
					result.push({ role: "user", content: [block] });
				}
				for (const img of m.images ?? []) {
					const last = result[result.length - 1];
					const imageBlock: AnthropicContentBlock = { type: "image", source: { type: "base64", media_type: img.mediaType, data: img.data } };
					if (last?.role === "user" && Array.isArray(last.content)) (last.content as AnthropicContentBlock[]).push(imageBlock);
					else result.push({ role: "user", content: [imageBlock] });
				}
				break;
			}
		}
	}
	return result;
}

// ── SSE line buffering ──
// fetch chunks split mid-line, so accumulate and only hand back complete lines;
// the trailing partial stays in `buffer` until its rest arrives. Uses a cursor
// index instead of repeatedly slicing `buffer.value` to stay O(N) on large chunks.
function* drainLines(buffer: { value: string }, chunk: string): Generator<string> {
	const text = buffer.value ? buffer.value + chunk : chunk;
	let start = 0;
	let nl = text.indexOf("\n", start);
	while (nl !== -1) {
		yield text.slice(start, nl);
		start = nl + 1;
		nl = text.indexOf("\n", start);
	}
	buffer.value = start < text.length ? text.slice(start) : "";
}

interface BlockState {
	type: "text" | "thinking" | "tool_use" | "unknown";
	toolId?: string;
	toolName?: string;
	json: string;
	/** Accumulated `signature_delta` of a thinking block; echoed on the next
	 *  request so the thinking block round-trips verbatim. */
	signature?: string;
}

/** New Claude families reject legacy enabled/budget_tokens thinking (HTTP 400).
 * Haiku 4.5 and Sonnet/Opus 4.6 and earlier retain the legacy mechanism. */
function usesAdaptiveThinking(model: string): boolean {
	return /^claude-(?:fable|mythos|opus|sonnet|haiku)-(?:[5-9]|[1-9]\d)(?:-|$)/i.test(model)
		|| /^claude-opus-4-(?:[7-9]|[1-9]\d)(?:-|$)/i.test(model);
}

// Map legacy svelka effort levels to Anthropic extended-thinking budget_tokens.
// Only sent for native Anthropic models (claude-*) on the official Anthropic host;
// MiniMax's Anthropic-compatible endpoint does not support the thinking block.
const EFFORT_TO_BUDGET: Record<string, number> = {
	low: 1024,
	medium: 5000,
	high: 10000,
	xhigh: 13000,
	max: 16000,
	ultracode: 32000,
};

// Stream `error` types that fail identically on every attempt (bad request,
// credentials, billing, permission, unknown model, oversized request); retrying
// them only burns the retry budget. Overload / rate-limit / api errors stay retryable.
const PERMANENT_STREAM_ERRORS = new Set([
	"invalid_request_error",
	"authentication_error",
	"billing_error",
	"permission_error",
	"not_found_error",
	"request_too_large",
]);

// AbortError (user Esc, steering submit, watchdog) is never retryable. Without
// this the retry layer re-attempts 3 times before surfacing, turning a
// near-instant abort into a multi-minute stall (mirrors the OpenAI provider).
function isAbortError(err: unknown): boolean {
	return (
		typeof err === "object" &&
		err !== null &&
		(err as { name?: unknown }).name === "AbortError"
	);
}

export class AnthropicProvider implements LLMProvider {
	readonly type: ProviderType;
	readonly model: string;
	private readonly apiKey: string;
	private readonly baseUrl: string;
	private readonly catalog: string[];
	/** Baseline effort from ProviderConfig (SVELKA_EFFORT at startup). */
	private readonly configEffort?: "low" | "medium" | "high" | "xhigh" | "max" | "ultracode";

	constructor(config: ProviderConfig, catalog?: string[]) {
		this.type = config.type;
		this.model = config.model;
		this.apiKey = config.apiKey;
		this.configEffort = config.reasoningEffort;
		// Strip a trailing slash so `${baseUrl}/v1/messages` never doubles up.
		this.baseUrl = (config.baseUrl ?? "https://api.anthropic.com").replace(
			/\/+$/,
			"",
		);
		this.catalog = catalog ?? [config.model];
	}

	private headers(betas: string[] = []): Record<string, string> {
		const h: Record<string, string> = {
			"content-type": "application/json",
			"anthropic-version": ANTHROPIC_VERSION,
		};
		if (betas.length > 0) h["anthropic-beta"] = betas.join(",");
		// Native Anthropic authenticates with x-api-key; the MiniMax-compatible host
		// (proven) authenticates with a Bearer token. Pick by exact hostname so a
		// spoofable substring (e.g. https://api.anthropic.com.evil.example) cannot
		// steer the auth style; each host gets the header it actually accepts.
		let host = "";
		try {
			host = new URL(this.baseUrl).hostname;
		} catch {
			// Malformed base URL: fall through to Bearer, same as any non-Anthropic host.
		}
		if (host === "api.anthropic.com") {
			h["x-api-key"] = this.apiKey;
		} else {
			h.authorization = `Bearer ${this.apiKey}`;
		}
		return h;
	}

	private isNativeAnthropicHost(): boolean {
		// Native Anthropic authenticates with x-api-key and is the only host
		// proven to accept the native knobs (extended cache TTL, adaptive
		// thinking, effort). Match by exact hostname: a spoofable substring
		// (https://api.anthropic.com.evil.example) must not steer these decisions.
		try {
			return new URL(this.baseUrl).hostname === "api.anthropic.com";
		} catch {
			return false;
		}
	}

	async *complete(
		request: CompletionRequest,
	): AsyncGenerator<CompletionEvent> {
		// Prompt caching: the prefix (tools then system) is identical every turn,
		// so mark its tail with cache_control to cache it. Anthropic caching is
		// prefix-based: the cached prefix is served at ~0.1x, the rest at full price.
		// GA since 2024, so no beta header is added; the anthropic-version header the
		// code already sends is enough. The "prompt-caching-2024-07-31" beta header is
		// no longer required (it would be harmless, but GA means we skip it).
		// Native api.anthropic.com supports the 1-hour prompt-cache TTL (beta
		// `extended-cache-ttl-2025-04-11`). Anthropic-compatible proxies (MiniMax)
		// are not proven to accept `ttl` or unknown beta headers, so they keep the
		// GA 5-minute cache and receive no beta header at all.
		const extendedTtl = this.isNativeAnthropicHost();
		const cacheMark = (): { type: "ephemeral"; ttl?: string } =>
			extendedTtl ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };
		const body: Record<string, unknown> = {
			model: request.model,
			max_tokens: request.maxTokens,
			// system as a block array so the last block can carry cache_control. The
			// snake_case keys ("cache_control", "ephemeral") are mandatory; camelCase
			// is silently ignored by the API.
			system: [
				{
					type: "text",
					text: request.systemPrompt,
					cache_control: cacheMark(),
				},
			],
			messages: toAnthropicMessages(sanitizeToolPairing(request.messages)),
			stream: true,
		};
		// Rolling two-boundary conversation breakpoints: mark both the newest turn
		// and the previous turn boundary so turns with many parallel tool calls do
		// not overrun Anthropic's bounded automatic look-back window.
		applyRollingMessageCacheBreakpoints(
			body.messages as { role: string; content: string | Record<string, unknown>[] }[],
			cacheMark,
		);
		if (request.tools.length > 0) {
			const tools = request.tools.map(toAnthropicTool);
			// Cache the tool definitions too: cache_control on the LAST tool so the
			// whole tools array (rendered before system) is part of the cached prefix.
			// Guarded by the length check above, so the index is always valid.
			const last = tools[tools.length - 1] as AnthropicTool & {
				cache_control?: { type: "ephemeral"; ttl?: string };
			};
			last.cache_control = cacheMark();
			body.tools = tools;
		}
		// Single chokepoint: Anthropic rejects >4 global cache_control markers with
		// HTTP 400. Cap right before snapshotting and serialization so cache-guard
		// and wire payload stay identical.
		capAnthropicCacheBreakpoints(body, ANTHROPIC_MAX_BREAKPOINTS);
		if (request.toolChoice && request.tools.length > 0) {
			body.tool_choice =
				request.toolChoice === "required"
					// Anthropic has no `required` tool_choice type — the API rejects it
					// with a 400. `any` is its exact semantic: force at least one tool call.
					? { type: "any" }
					: request.toolChoice === "none"
						? { type: "none" }
						: { type: "auto" };
		}
		// Haiku 5.5 / Claude 5+ and Opus 4.7+ use adaptive thinking, not
		// enabled + budget_tokens. They reject non-default sampling temperature.
		// MiniMax's Anthropic-compatible endpoint must NOT get native knobs.
		const nativeAnthropic = this.isNativeAnthropicHost();
		const adaptive = nativeAnthropic && usesAdaptiveThinking(request.model);
		if (request.temperature !== undefined && !adaptive) body.temperature = request.temperature;
		const effort = request.reasoningEffort ?? this.configEffort;
		if (effort && nativeAnthropic) {
			if (adaptive) {
				body.thinking = { type: "adaptive" };
				body.output_config = { effort: effort === "ultracode" ? "max" : effort };
			} else {
				const budget = EFFORT_TO_BUDGET[effort];
				if (budget !== undefined) {
					body.thinking = { type: "enabled", budget_tokens: budget };
					// The Messages API rejects max_tokens <= budget_tokens with a 400.
					// Effort is the operator's explicit request, so raise the output
					// budget rather than silently downgrading the reasoning budget.
					if (typeof body.max_tokens === "number" && body.max_tokens <= budget) {
						body.max_tokens = budget + 1024;
					}
				}
			}
		}

		// Cache-guard phase 1: snapshot the exact wire-level cache prefix
		// (tools + system + knobs) so a later cache_read drop can be explained.
		// Keyed by model + first message; see cache-guard.ts.
		const requestId = crypto.randomUUID();
		const cacheGuardKey = recordPromptState({
			requestId,
			model: request.model,
			system: body.system,
			tools: body.tools as { name?: string }[] | undefined,
			thinking: body.thinking,
			temperature: body.temperature,
			firstMessage: request.messages[0]?.content,
			sessionId: request.cacheSessionId,
			systemChars: request.systemPrompt.length,
			messages: request.messages,
			isKeepalive: request.isKeepalive,
		});

		const timing = startRequestTiming(requestId, this.type, request.model, request.isKeepalive);
		try {
			let res: Response;
			try {
				res = await fetch(`${this.baseUrl}/v1/messages`, {
					method: "POST",
					headers: this.headers(extendedTtl ? ["extended-cache-ttl-2025-04-11"] : []),
					body: JSON.stringify(body),
					signal: request.signal,
				});
			} catch (err: unknown) {
				timing.finish(request.signal?.aborted ? "cancelled" : "error");
				yield {
					type: "error",
					error: err instanceof Error ? err.message : String(err),
					retryable: !isAbortError(err),
				};
				return;
			}

			if (!res.ok || !res.body) {
				const text = await res.text().catch(() => "");
				const ra = res.headers.get("retry-after");
				timing.finish(request.signal?.aborted ? "cancelled" : "error");
				yield {
					type: "error",
					error: `Anthropic API ${res.status}: ${condenseErrorBody(text).slice(0, 500)}`,
					status: res.status,
					retryable: res.status === 429 || res.status >= 500,
					retryAfterMs: ra ? Number(ra) * 1000 : undefined,
				};
				return;
			}

			const reader = res.body.getReader();
			const timedReader = createIdleTimedReader(reader, undefined, request.signal);
			const decoder = new TextDecoder();
			const buffer = { value: "" };
			const coalescer = new StreamEventCoalescer();
			const blocks = new Map<number, BlockState>();
			const toolArgumentLimit = maxToolArgumentChars();
			let lastToolProgressAt = 0;
			let stopReason: string | undefined;
			let usageIn = 0;
			let usageOut = 0;
			let usageCacheRead = 0;
			let usageCacheCreate = 0;
			let uncachedInput: number | undefined;
			let sawDone = false;
			let pendingRead: ReturnType<typeof timedReader.read> | null = null;
			let streamStopped = false;

			try {
				while (!streamStopped) {
					if (!pendingRead) {
						pendingRead = timedReader.read();
					}
					let chunkResult: Awaited<typeof pendingRead> | null = null;
					if (coalescer.hasPending()) {
						const waitMs = coalescer.flushRemainingWaitMs();
						if (waitMs <= 0) {
							const pending = coalescer.takePending();
							if (pending) yield pending;
							continue;
						}
						let flushTimer: ReturnType<typeof setTimeout> | undefined;
						try {
							const raceResult = await Promise.race([
								pendingRead.then((value) => ({ kind: "chunk" as const, value })),
								new Promise<{ kind: "flush" }>((resolve) => {
									flushTimer = setTimeout(() => resolve({ kind: "flush" }), Math.max(1, waitMs));
								}),
							]);
							if (raceResult.kind === "flush") {
								const pending = coalescer.takePending();
								if (pending) yield pending;
								continue;
							}
							chunkResult = raceResult.value;
						} finally {
							if (flushTimer !== undefined) clearTimeout(flushTimer);
						}
					} else {
						chunkResult = await pendingRead;
					}
					pendingRead = null;

					let lineIter: Iterable<string>;
					if (chunkResult.done) {
						const tail = decoder.decode();
						if (tail) buffer.value += tail;
						if (!buffer.value) break;
						lineIter = buffer.value.split("\n");
						buffer.value = "";
						streamStopped = true;
					} else {
						lineIter = drainLines(buffer, decoder.decode(chunkResult.value, { stream: true }));
					}

					for (const line of lineIter) {
						const trimmed = line.trim();
						if (!trimmed.startsWith("data:")) continue;
						const payload = trimmed.slice(5).trim();
						if (!payload || payload === "[DONE]") continue;
						let ev: Record<string, unknown>;
						try {
							ev = JSON.parse(payload);
						} catch {
							continue; // skip a non-JSON keep-alive line
						}

						switch (ev.type) {
							case "message_start": {
								const u = (
									ev.message as {
										usage?: {
											input_tokens?: number;
											cache_read_input_tokens?: number;
											cache_creation_input_tokens?: number;
										};
									}
								)?.usage;
								const base = typeof u?.input_tokens === "number" ? u.input_tokens : 0;
								usageCacheRead =
									typeof u?.cache_read_input_tokens === "number"
										? u.cache_read_input_tokens
										: 0;
								usageCacheCreate =
									typeof u?.cache_creation_input_tokens === "number"
										? u.cache_creation_input_tokens
										: 0;
								usageIn = base + usageCacheRead + usageCacheCreate;
								if (typeof u?.cache_read_input_tokens === "number" ||
									typeof u?.cache_creation_input_tokens === "number") {
									uncachedInput = base;
								}
								checkCacheBreak(
									cacheGuardKey, usageCacheRead, usageCacheCreate,
									request.isKeepalive, requestId, usageCacheCreate + (uncachedInput ?? 0),
								);
								break;
							}
							case "content_block_start": {
								const idx = ev.index as number;
								const cb = ev.content_block as {
									type?: string;
									id?: string;
									name?: string;
								};
								if (cb?.type === "tool_use") {
									timing.content();
									const pending = coalescer.takePending();
									if (pending) yield pending;
								}
								blocks.set(idx, {
									type:
										cb?.type === "tool_use"
											? "tool_use"
											: cb?.type === "thinking"
												? "thinking"
												: cb?.type === "text"
													? "text"
													: "unknown",
									toolId: cb?.id,
									toolName: cb?.name,
									json: "",
								});
								break;
							}
							case "content_block_delta": {
								const idx = ev.index as number;
								const delta = ev.delta as {
									type?: string;
									text?: string;
									thinking?: string;
									partial_json?: string;
									signature?: string;
								};
								if (delta?.type === "text_delta" && delta.text) {
									timing.content();
									for (const outEv of coalescer.queue({ type: "text", content: delta.text })) {
										yield outEv;
									}
								} else if (delta?.type === "thinking_delta" && delta.thinking) {
									timing.content();
									for (const outEv of coalescer.queue({ type: "thinking", content: delta.thinking })) {
										yield outEv;
									}
								} else if (delta?.type === "signature_delta" && delta.signature) {
									const b = blocks.get(idx);
									if (b) b.signature = (b.signature ?? "") + delta.signature;
								} else if (delta?.type === "input_json_delta") {
									const b = blocks.get(idx);
									if (b) {
										const fragment = delta.partial_json ?? "";
										if (b.json.length + fragment.length > toolArgumentLimit) {
											throw new Error(
												`tool arguments exceeded ${toolArgumentLimit} characters ` +
												`for ${b.toolName || "unknown tool"}`,
											);
										}
										b.json += fragment;
										const now = performance.now();
										if (b.type === "tool_use" && b.json.length > 0 && now - lastToolProgressAt >= 150) {
											lastToolProgressAt = now;
											yield {
												type: "tool_progress",
												toolProgress: { name: b.toolName ?? "", chars: b.json.length, index: idx },
											};
										}
									}
								}
								break;
							}
							case "content_block_stop": {
								const idx = ev.index as number;
								const b = blocks.get(idx);
								if (b && b.type === "thinking" && b.signature) {
									const pending = coalescer.takePending();
									if (pending) yield pending;
									yield { type: "thinking", thinkingSignature: b.signature };
								} else if (b && b.type === "tool_use") {
									const pending = coalescer.takePending();
									if (pending) yield pending;
									yield {
										type: "tool_call",
										toolCall: finalizeToolCall(b),
									};
								}
								break;
							}
							case "message_delta": {
								const pending = coalescer.takePending();
								if (pending) yield pending;
								const d = ev.delta as { stop_reason?: string };
								if (d?.stop_reason) stopReason = normalizeStopReason(d.stop_reason);
								const u = ev.usage as { output_tokens?: number };
								if (typeof u?.output_tokens === "number") usageOut = u.output_tokens;
								break;
							}
							case "message_stop": {
								const pending = coalescer.takePending();
								if (pending) yield pending;
								sawDone = true;
								break;
							}
							case "error": {
								const pending = coalescer.takePending();
								if (pending) yield pending;
								const e = ev.error as { message?: string; type?: string };
								timing.finish(request.signal?.aborted ? "cancelled" : "error");
								yield {
									type: "error",
									error: e?.message ?? "anthropic stream error",
									retryable: !PERMANENT_STREAM_ERRORS.has(e?.type ?? ""),
								};
								return;
							}
						}
					}
				}
				const trailing = coalescer.takePending();
				if (trailing) yield trailing;
			} catch (err: unknown) {
				const trailing = coalescer.takePending();
				if (trailing) yield trailing;
				timing.finish(request.signal?.aborted ? "cancelled" : "error");
				yield {
					type: "error",
					error: err instanceof Error ? err.message : String(err),
					retryable: !isAbortError(err),
				};
				return;
			} finally {
				timedReader.dispose();
				if (pendingRead) void pendingRead.catch(() => {});
				// Cancel the body reader so an abandoned generator (consumer breaks early,
				// or completeSync throws on an SSE error while the socket is still live)
				// releases the HTTP connection instead of leaking it until GC. Guard the
				// call: a real ReadableStreamDefaultReader always has cancel(), but a test
				// mock (or an exotic body) may not.
				if (typeof reader.cancel === "function") {
					void reader.cancel().catch(() => {});
				}
			}

			// Emit done whenever the stream signalled completion (message_stop) or simply
			// ended cleanly, carrying the usage the agent loop meters on.
			if (sawDone || stopReason !== undefined || usageOut > 0) {
				timing.finish("ok", usageIn, usageOut);
				yield {
					type: "done",
					stopReason,
					usage: {
						input: usageIn,
						output: usageOut,
						cacheHit: usageCacheRead,
						cacheMiss: usageCacheCreate,
						...(uncachedInput !== undefined ? { uncachedInput } : {}),
					},
				};
			}
			timing.finish("error");
		} finally {
			timing.finish("cancelled");
		}
	}

	async completeSync(request: CompletionRequest): Promise<string> {
		return collectCompletionText(this.complete(request));
	}

	async healthCheck(): Promise<boolean> {
		// The Messages API has no cheap catalog probe on every compatible host
		// (MiniMax's /models 404s), so treat "a key is configured" as reachable
		// rather than spending a real generation on a health check.
		return this.apiKey.length > 0;
	}

	async listModels(): Promise<string[]> {
		return this.catalog;
	}
}

function finalizeToolCall(b: BlockState): ToolCall {
	let input: Record<string, unknown> = {};
	let argsError: string | undefined;
	if (b.json.trim()) {
		try {
			const parsed = JSON.parse(b.json);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) input = parsed;
			else argsError = "arguments JSON is not an object";
		} catch {
			argsError = "arguments JSON is unparseable";
		}
	}
	return {
		id: b.toolId ?? "",
		name: b.toolName ?? "",
		input,
		// Broken tool_use guard: the raw prefix (bounded) rides along so the
		// engine's synthetic error result can show the model WHERE its call
		// broke instead of executing it with empty inputs.
		...(argsError ? { argsError: `${argsError}: ${b.json.slice(0, 512)}` } : {}),
	};
}
