// OpenAI-compatible provider.
// Handles OpenAI, DeepSeek (reasoning_content), MiniMax, and any OpenAI-compatible endpoint.
import { type ChatCompletionChunk, OpenAICompatClient } from "./openai-http.ts";
import type { CompletionEvent, CompletionRequest, ProviderConfig, ProviderType } from "../types/core.ts";
import type { LLMProvider } from "./provider.ts";
import { sanitizeToolPairing } from "./message-sanitize.ts";
import { mark as ttftMark } from "../telemetry/latency-probe.ts";
import { recordPromptState, checkCacheBreak, startRequestTiming } from "./cache-guard.ts";
import { normalizeStopReason } from "./stop-reason.ts";
import { collectCompletionText, maxToolArgumentChars } from "./stream-collect.ts";
import { coerceToolInputBySchema } from "../tools/coerce-input.ts";
import {
	type DsmlFilterState,
	TEXT_TOOL_OPEN,
	type ThinkState,
	type ToolCallAccumulatorState,
	StreamEventCoalescer,
	applyToolCallDeltas,
	createDsmlFilterState,
	filterDsmlChunk,
	flushDsmlFilter,
	flushRemainingToolCalls,
	mayStillBecomeTextToolMarkup,
	parseTextToolMarkup,
	splitThinkContent,
} from "./openai-stream.ts";
import {
	buildProviderFailureEvent,
	clearToolUnsupportedCacheForTest,
	demoteLateSystemMessages,
	extractCacheHit,
	isToolsUnsupportedError,
	markToolUnsupported,
	openRouterAttribution,
	prepareOpenAIWire,
	sanitizeMessagesForToolless,
	stripInjectedUserContextForLocal,
	systemMessage,
	toOpenAIMessages,
	toOpenAITool,
	withFreeModelHint,
} from "./openai-wire.ts";

export {
	clearToolUnsupportedCacheForTest,
	demoteLateSystemMessages,
	extractCacheHit,
	isToolsUnsupportedError,
	openRouterAttribution,
	parseTextToolMarkup,
	sanitizeMessagesForToolless,
	sanitizeToolPairing,
	stripInjectedUserContextForLocal,
	toOpenAIMessages,
	toOpenAITool,
	withFreeModelHint,
};

function debugRenderLoop(line: string): void {
	if (process.env.SVELKA_DEBUG_RENDERLOOP !== "1") return;
	const fs = require("node:fs") as typeof import("node:fs");
	fs.appendFileSync("/tmp/nakata-spin.log", `${Date.now()} ${line}\n`);
}

function resolveStreamIdleMs(): number {
	const explicit = Number(process.env.SVELKA_STREAM_IDLE_MS);
	if (explicit > 0) return explicit;
	const stall = Number(process.env.SVELKA_STREAM_STALL_TIMEOUT_MS);
	return stall > 0 ? stall : 180_000;
}

export class OpenAIProvider implements LLMProvider {
	readonly type: ProviderType = "openai";
	readonly model: string;
	protected client: OpenAICompatClient;
	/** Baseline effort from ProviderConfig (SVELKA_EFFORT at startup). */
	private readonly configEffort?: "low" | "medium" | "high" | "xhigh" | "max" | "ultracode";
	/** Preserved custom-provider OpenRouter routing rules after prefix stripping. */
	private readonly providerRouting?: Record<string, unknown>;

	constructor(config: ProviderConfig) {
		this.model = config.model;
		this.configEffort = config.reasoningEffort;
		this.providerRouting = config.providerRouting;
		this.client = new OpenAICompatClient({
			apiKey: config.apiKey,
			baseURL: config.baseUrl,
			defaultHeaders: openRouterAttribution(config.baseUrl),
		});
	}

	async *complete(request: CompletionRequest): AsyncGenerator<CompletionEvent> {
		debugRenderLoop(`OpenAIProvider.complete model=${request.model} baseURL=${this.client.baseURL}`);
		const wire = prepareOpenAIWire(request, {
			providerType: this.type,
			baseURL: this.client.baseURL,
			configEffort: this.configEffort,
			providerRouting: this.providerRouting,
		});
		let activeTools = wire.activeTools;
		if (process.env.SVELKA_DEBUG_PROVIDER === "1") {
			process.stderr.write(
				`[provider-effort] request=${String(request.reasoningEffort)} config=${String(this.configEffort)} model=${request.model} endpoint=${this.client.baseURL}\n`,
			);
		}
		const coalescer = new StreamEventCoalescer();
		// TTFT probe (SVELKA_TTFT=1): mark the dispatch boundary. Streaming provider,
		// so first_event/first_content ARE observable; true first-byte is
		// SDK-abstracted (create() resolving = stream_open). Zero-cost when disabled.
		const requestId = crypto.randomUUID();
		const ttftMeta = {
			requestId,
			provider: this.type,
			model: request.model,
			endpoint: this.client.baseURL,
			streaming: true,
			unobservable: ["request_sent" as const], // SDK hides raw socket write
		};
		let ttftFirstEvent = false;
		let ttftFirstContent = false;
		const cacheGuardKey = recordPromptState({
			requestId,
			model: request.model,
			system: systemMessage(wire.effectiveSystemPrompt, wire.wireModel),
			tools: activeTools as { name?: string }[] | undefined,
			thinking: wire.effort ?? null,
			temperature: request.temperature,
			firstMessage: request.messages[0]?.content,
			sessionId: request.cacheSessionId,
			systemChars: wire.effectiveSystemPrompt.length,
			messages: request.messages,
			isKeepalive: request.isKeepalive,
		});
		const timing = startRequestTiming(requestId, this.type, request.model, request.isKeepalive);
		try {
			debugRenderLoop(`OpenAIProvider.create-before tools=${activeTools?.length ?? 0}`);
			ttftMark("dispatch_start", ttftMeta);
			let stream: AsyncIterable<ChatCompletionChunk>;
			try {
				stream = await this.client.chat.completions.create(
					wire.buildBody(activeTools),
					{ signal: request.signal },
				);
			} catch (createErr: unknown) {
				if (activeTools && isToolsUnsupportedError(createErr)) {
					markToolUnsupported(wire.noToolsKey);
					activeTools = undefined;
					stream = await this.client.chat.completions.create(
						wire.buildBody(undefined),
						{ signal: request.signal },
					);
				} else {
					throw createErr;
				}
			}
			// create() resolved: the SDK has the HTTP response/stream handle.
			ttftMark("stream_open", ttftMeta);
			debugRenderLoop("OpenAIProvider.create-after");

			const toolState: ToolCallAccumulatorState = {
				toolCalls: new Map(),
				emitted: new Set(),
				maxIndexSeen: -1,
				lastToolProgressAt: 0,
			};
			const toolArgumentLimit = maxToolArgumentChars();
			let capturedUsage:
				| {
						input: number;
						output: number;
						cacheHit?: number;
						cacheMiss?: number;
				  }
				| undefined;
			let finishReason: string | undefined;
			let yieldedEvents = false;
			let syntheticTextToolCalls = 0;
			const thinkState: ThinkState = { inside: false, carry: "" };
			const contentDsmlState: DsmlFilterState = createDsmlFilterState();
			const reasoningDsmlState: DsmlFilterState = createDsmlFilterState();
			const allowedTextToolNames = new Set(request.tools.map((tool) => tool.name));
			const toolSchemaByName = new Map<string, Record<string, unknown>>();
			for (const tool of request.tools) {
				toolSchemaByName.set(tool.name, tool.parametersJsonSchema);
				toolSchemaByName.set(tool.name.toLowerCase(), tool.parametersJsonSchema);
			}
			const normalizeToolCallEvent = (event: CompletionEvent): CompletionEvent => {
				const toolCall = event.toolCall;
				if (event.type !== "tool_call" || !toolCall || toolCall.argsError) return event;
				const schema =
					toolSchemaByName.get(toolCall.name) ??
					toolSchemaByName.get(toolCall.name.toLowerCase());
				if (!schema) return event;
				const coerced = coerceToolInputBySchema(schema, toolCall.input);
				return coerced === toolCall.input
					? event
					: { type: "tool_call", toolCall: { ...toolCall, input: coerced } };
			};
			let textToolProbe = "";
			let textToolProbeActive = allowedTextToolNames.size > 0;
			let textToolCapture = false;
			const queueCleanContent = (clean: string): CompletionEvent[] => {
				if (!clean) return [];
				const ready: CompletionEvent[] = [];
				for (const split of splitThinkContent(clean, thinkState)) {
					for (const event of coalescer.queue(split)) ready.push(event);
				}
				return ready;
			};
			const queueContent = (content: string): CompletionEvent[] =>
				queueCleanContent(filterDsmlChunk(content, contentDsmlState));
			let chunkCount = 0;
			const streamIdleMs = resolveStreamIdleMs();
			const streamIterator = stream[Symbol.asyncIterator]();
			let streamEnded = false;
			let lastChunkAt = performance.now();

			type StreamWaitResult =
				| { kind: "chunk"; value: IteratorResult<ChatCompletionChunk> }
				| { kind: "error"; error: unknown }
				| { kind: "flush" }
				| { kind: "idle" };

			let nextInFlight = false;
			let readyChunk:
				| { kind: "chunk"; value: IteratorResult<ChatCompletionChunk> }
				| { kind: "error"; error: unknown }
				| null = null;
			let waiter: ((res: StreamWaitResult) => void) | null = null;
			let idleAlarmFired = false;
			let flushAlarmDue = false;
			let disposed = false;
			let flushTimer: ReturnType<typeof setTimeout> | undefined;

			const onIdleTimer = (): void => {
				idleTimer = undefined;
				if (disposed) return;
				const remaining = streamIdleMs - (performance.now() - lastChunkAt);
				if (remaining > 0) {
					idleTimer = setTimeout(onIdleTimer, Math.max(1, remaining));
					return;
				}
				if (waiter) {
					const w = waiter;
					waiter = null;
					w({ kind: "idle" });
				} else {
					idleAlarmFired = true;
				}
			};
			let idleTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(onIdleTimer, streamIdleMs);

			const onFlushTimer = (): void => {
				flushTimer = undefined;
				if (disposed || !coalescer.hasPending()) return;
				const remaining = coalescer.flushRemainingWaitMs();
				if (remaining > 1) {
					flushTimer = setTimeout(onFlushTimer, Math.max(1, remaining));
					return;
				}
				if (waiter) {
					const w = waiter;
					waiter = null;
					w({ kind: "flush" });
				} else {
					flushAlarmDue = true;
				}
			};

			const onChunk = (value: IteratorResult<ChatCompletionChunk>): void => {
				nextInFlight = false;
				const res: StreamWaitResult = { kind: "chunk", value };
				if (waiter) {
					const w = waiter;
					waiter = null;
					w(res);
				} else {
					readyChunk = res;
				}
			};
			const onError = (error: unknown): void => {
				nextInFlight = false;
				const res: StreamWaitResult = { kind: "error", error };
				if (waiter) {
					const w = waiter;
					waiter = null;
					w(res);
				} else {
					readyChunk = res;
				}
			};

			try {
				while (true) {
					if (idleAlarmFired || performance.now() - lastChunkAt >= streamIdleMs) {
						throw new Error(
							`provider stream stalled: no data for ${Math.round(streamIdleMs / 1000)}s (provider may be overloaded)`,
						);
					}
					if (coalescer.hasPending()) {
						if (flushAlarmDue) {
							flushAlarmDue = false;
							const pending = coalescer.takePending();
							if (pending) yield pending;
							continue;
						}
						if (flushTimer === undefined) {
							const flushRemaining = coalescer.flushRemainingWaitMs();
							if (flushRemaining <= 0) {
								const pending = coalescer.takePending();
								if (pending) yield pending;
								continue;
							}
							flushTimer = setTimeout(onFlushTimer, Math.max(1, flushRemaining));
						}
					} else {
						flushAlarmDue = false;
					}

					let ev: StreamWaitResult;
					if (readyChunk) {
						ev = readyChunk;
						readyChunk = null;
					} else {
						if (!nextInFlight) {
							nextInFlight = true;
							streamIterator.next().then(onChunk, onError);
						}
						ev = await new Promise<StreamWaitResult>((resolve) => {
							waiter = resolve;
						});
					}

					if (ev.kind === "idle") {
						throw new Error(
							`provider stream stalled: no data for ${Math.round(streamIdleMs / 1000)}s (provider may be overloaded)`,
						);
					}
					if (ev.kind === "flush") {
						if (coalescer.hasPending()) {
							const pending = coalescer.takePending();
							if (pending) yield pending;
						}
						continue;
					}
					if (ev.kind === "error") {
						throw ev.error;
					}
					const next = ev.value;
					if (next.done) {
						streamEnded = true;
						break;
					}
					const chunk = next.value;
					lastChunkAt = performance.now();
					if (!ttftFirstEvent) {
						ttftFirstEvent = true;
						ttftMark("first_event", ttftMeta);
					}
					if (process.env.SVELKA_DEBUG_RENDERLOOP === "1") {
						if (++chunkCount === 1 || chunkCount % 200 === 0) {
							debugRenderLoop(
								`OpenAIProvider.chunk #${chunkCount} ${JSON.stringify(chunk).slice(0, 800)}`,
							);
						}
					}
					if (chunk.usage) {
						const input = chunk.usage.prompt_tokens;
						const reportedHit = extractCacheHit(chunk.usage);
						// Some gateways fill the legacy miss field with zero even
						// on partial hits. The standard total already includes hits.
						const cacheHit = reportedHit !== undefined && Number.isSafeInteger(reportedHit) &&
							reportedHit >= 0 && reportedHit <= input ? reportedHit : undefined;
						const rawMiss = chunk.usage.prompt_cache_miss_tokens;
						const reportedMiss = rawMiss !== undefined && Number.isSafeInteger(rawMiss) &&
							rawMiss >= 0 && rawMiss <= input ? rawMiss : undefined;
						const cacheMiss = cacheHit !== undefined &&
							(reportedMiss === undefined || (reportedMiss === 0 && cacheHit < input))
							? input - cacheHit : reportedMiss;
						capturedUsage = {
							input,
							output: chunk.usage.completion_tokens,
							cacheHit,
							cacheMiss,
						};
					}
					const delta = chunk.choices?.[0]?.delta;
					if (!delta) continue;

					// DeepSeek / Ollama Cloud / o-series reasoning fields (`reasoning` or `reasoning_content`).
					const deltaWire = delta as { reasoning?: string; reasoning_content?: string };
					const reasoning = deltaWire.reasoning ?? deltaWire.reasoning_content;
					if (reasoning) {
						if (!ttftFirstContent) {
							ttftFirstContent = true;
							timing.content();
							ttftMark("first_content", ttftMeta);
						}
						const cleanReasoning = filterDsmlChunk(reasoning, reasoningDsmlState);
						if (cleanReasoning) {
							yieldedEvents = true;
							for (const event of coalescer.queue({ type: "thinking", content: cleanReasoning })) {
								yield event;
							}
						}
					}

					if (delta.content) {
						if (!ttftFirstContent) {
							ttftFirstContent = true;
							timing.content();
							ttftMark("first_content", ttftMeta);
						}
						if (textToolProbeActive || textToolCapture) {
							textToolProbe += delta.content;
							if (!textToolCapture && textToolProbe.includes(TEXT_TOOL_OPEN)) {
								textToolCapture = true;
								textToolProbeActive = false;
							} else if (!textToolCapture && !mayStillBecomeTextToolMarkup(textToolProbe)) {
								for (const event of queueContent(textToolProbe)) yield event;
								yieldedEvents = true;
								textToolProbe = "";
								textToolProbeActive = false;
							}
						} else {
							yieldedEvents = true;
							for (const event of queueContent(delta.content)) yield event;
						}
					}

					if (delta.tool_calls) {
						if (delta.tool_calls.length && !ttftFirstContent) {
							ttftFirstContent = true;
							timing.content();
							ttftMark("first_content", ttftMeta);
						}
						// Native tool_calls are authoritative; drop any textual duplicate or flush probe.
						if (textToolCapture) {
							textToolProbe = "";
							textToolCapture = false;
							textToolProbeActive = false;
						} else if (textToolProbe) {
							for (const event of queueContent(textToolProbe)) yield event;
							yieldedEvents = true;
							textToolProbe = "";
							textToolProbeActive = false;
						}
						const pending = coalescer.takePending();
						if (pending) yield pending;
						for (const event of applyToolCallDeltas(delta.tool_calls, toolState, toolArgumentLimit)) {
							yield normalizeToolCallEvent(event);
						}
					}

					const chunkFinish = chunk.choices?.[0]?.finish_reason;
					if (chunkFinish) {
						const pending = coalescer.takePending();
						if (pending) yield pending;
						finishReason = chunkFinish;
						for (const event of flushRemainingToolCalls(toolState)) {
							yield normalizeToolCallEvent(event);
						}
					}
				}
			} finally {
				disposed = true;
				if (idleTimer !== undefined) clearTimeout(idleTimer);
				if (flushTimer !== undefined) clearTimeout(flushTimer);
				if (!streamEnded && typeof streamIterator.return === "function") {
					try {
						await streamIterator.return();
					} catch {
						// Ignore iterator close errors during early exit/error unwind.
					}
				}
			}

			// Some OpenAI-compatible routes serialize tool calls as textual <invoke> markup.
			if (textToolProbe) {
				const parsed =
					textToolCapture &&
					(finishReason !== undefined || capturedUsage !== undefined)
						? parseTextToolMarkup(textToolProbe, allowedTextToolNames)
						: null;
				if (parsed) {
					const pending = coalescer.takePending();
					if (pending) yield pending;
					for (const call of parsed) {
						syntheticTextToolCalls++;
						yield normalizeToolCallEvent({ type: "tool_call", toolCall: call });
					}
				} else {
					yieldedEvents = true;
					for (const event of queueContent(textToolProbe)) yield event;
				}
				textToolProbe = "";
				textToolCapture = false;
				textToolProbeActive = false;
			}

			// Flush any held-back tail so no non-control streamed character is lost.
			const remainingReasoning = flushDsmlFilter(reasoningDsmlState);
			if (remainingReasoning) {
				yieldedEvents = true;
				for (const event of coalescer.queue({ type: "thinking", content: remainingReasoning })) {
					yield event;
				}
			}
			const remainingContent = flushDsmlFilter(contentDsmlState);
			if (remainingContent) {
				yieldedEvents = true;
				for (const event of queueCleanContent(remainingContent)) yield event;
			}
			if (thinkState.carry) {
				for (const event of coalescer.queue({
					type: thinkState.inside ? "thinking" : "text",
					content: thinkState.carry,
				})) {
					yield event;
				}
				thinkState.carry = "";
			}
			{
				const pending = coalescer.takePending();
				if (pending) yield pending;
			}

			if (
				yieldedEvents ||
				toolState.emitted.size > 0 ||
				syntheticTextToolCalls > 0 ||
				finishReason !== undefined ||
				capturedUsage !== undefined
			) {
				// Safety net: seal accumulated tool calls when completion was signaled by usage without finish_reason.
				for (const event of flushRemainingToolCalls(toolState)) {
					yield event;
				}
				if (!ttftFirstContent && (toolState.emitted.size > 0 || syntheticTextToolCalls > 0)) {
					ttftFirstContent = true;
					timing.content();
					ttftMark("first_content", ttftMeta);
				}
				timing.finish("ok", capturedUsage?.input, capturedUsage?.output);
				ttftMark("stream_end", {
					...ttftMeta,
					inputTokens: capturedUsage?.input,
					outputTokens: capturedUsage?.output,
					cachedTokens: capturedUsage?.cacheHit,
				});
				if (capturedUsage?.cacheHit !== undefined) {
					checkCacheBreak(
						cacheGuardKey,
						capturedUsage.cacheHit,
						0,
						request.isKeepalive,
						requestId,
						capturedUsage.cacheMiss,
					);
				}
				yield {
					type: "done",
					stopReason: normalizeStopReason(finishReason ?? (capturedUsage ? "stop" : undefined)),
					usage: capturedUsage,
				};
			} else {
				timing.finish("error");
				ttftMark("stream_end", { ...ttftMeta, note: "empty" });
				yield {
					type: "error",
					error: `provider stream closed with no events (model: ${this.model})`,
					retryable: true,
				};
			}
		} catch (err: unknown) {
			timing.finish(request.signal?.aborted ? "cancelled" : "error");
			ttftMark("stream_end", { ...ttftMeta, note: "error" });
			const pending = coalescer.takePending();
			if (pending) yield pending;
			yield buildProviderFailureEvent(err, this.type, this.client.baseURL, request.model);
		} finally {
			timing.finish("cancelled");
		}
	}

	async completeSync(request: CompletionRequest): Promise<string> {
		// Prefer real final text whenever present; only fall back to reasoning when
		// the provider produced no text at all (DeepSeek reasoning-only replies).
		return collectCompletionText(this.complete(request), { fallbackToThinking: true });
	}

	async healthCheck(): Promise<boolean> {
		try {
			const r = await this.client.models.list();
			return r.data.length > 0;
		} catch {
			return false;
		}
	}

	async listModels(): Promise<string[]> {
		try {
			const r = await this.client.models.list();
			return r.data.map((m) => m.id);
		} catch {
			return [this.model];
		}
	}
}

export class DeepSeekProvider extends OpenAIProvider {
	readonly type = "deepseek" as const;
	constructor(config: ProviderConfig) {
		super({
			...config,
			baseUrl: config.baseUrl ?? "https://api.deepseek.com/v1",
		});
	}
	async listModels(): Promise<string[]> {
		// Only what the live DeepSeek /models endpoint actually serves.
		// V4.1-Flash (released 2026-09-10) is the default Flash model; the
		// legacy "deepseek-v4-flash" checkpoint is decommissioned (2026-10-31).
		return ["deepseek-v4-pro", "deepseek-v4.1-flash"];
	}
}
