// OpenAI-compatible wire serialization, model capability gating, toolless fallback cache,
// and provider error normalization.
import { createHash } from "node:crypto";
import { isNakataGoGatewayUrl } from "../auth/oauth.ts";
import type {
	ChatCompletionContentPart,
	ChatCompletionCreateParamsStreaming,
	ChatCompletionMessageParam,
	ChatCompletionTool,
} from "./openai-http.ts";
import type {
	CompletionEvent,
	CompletionRequest,
	ConversationMessage,
	ImageContent,
	ProviderType,
	ToolDefinition,
} from "../types/core.ts";
import { sanitizeToolPairing } from "./message-sanitize.ts";
import { openAICompatibleWireModel } from "./ollama-wire.ts";
import { freeOpenRouterModel } from "./model-catalog.ts";
import { matchCustomProvider, matchOpenRouterModelRouting } from "./custom-providers.ts";
import { condenseErrorBody } from "./error-body.ts";
import { capabilitiesOf, modelTail } from "./model-capabilities.ts";
import { resolveWireEffort } from "./wire-effort.ts";

// Ollama Cloud rejects requests without a token budget (finish_reason "load",
// usage 0/0); route a sane default instead of omitting the field.
export const DEFAULT_MAX_TOKENS = 4096;

const LOCAL_OLLAMA_SYSTEM_PROMPT =
	"You are Nakata, a direct, capable AI assistant running locally. Answer the user's request directly and concisely in their language.";

// OpenRouter app attribution (openrouter.ai/docs/app-attribution): without
// HTTP-Referer no app page is created and usage never shows in its rankings.
export function openRouterAttribution(baseUrl: string | undefined): Record<string, string> | undefined {
	if (!baseUrl || !/^https:\/\/openrouter\.ai\//.test(baseUrl)) return undefined;
	return {
		"HTTP-Referer": "https://nakata.app/nakata-cli",
		"X-OpenRouter-Title": "Nakata",
		"X-OpenRouter-Categories": "cli-agent",
	};
}

// Deterministic per-conversation sticky key for OpenRouter provider & KV-cache
// routing (session_id + prompt_cache_key). Prefers an explicit cacheSessionId
// so concurrent sessions with matching/empty opening messages never collide, and
// otherwise anchors on the first non-empty user message (stripped of dynamic
// task context) so the key stays identical across turns and fitContextBudget
// marker prepends. Never emitted for non-OpenRouter endpoints.
export function openRouterCacheKey(
	baseUrl: string | undefined,
	wireModel: string,
	messages: readonly ConversationMessage[],
	cacheSessionId?: string,
	systemPrompt?: string,
): string | undefined {
	if (!baseUrl || (!/^https:\/\/openrouter\.ai\//.test(baseUrl) && !isNakataGoGatewayUrl(baseUrl))) {
		return undefined;
	}
	const trimmedSys = systemPrompt?.trim();
	// On direct OpenRouter, anchoring prompt_cache_key on (model + static system prompt)
	// without per-session random session_id lets sequential AND concurrent runs with
	// the same system prompt share warm Turn-1 KV cache blocks instead of scattering
	// Turn 1 onto cold upstream replicas.
	if (/^https:\/\/openrouter\.ai\//.test(baseUrl) && trimmedSys) {
		const digest = createHash("sha256")
			.update(`${wireModel}\0sys\0${trimmedSys}`)
			.digest("hex")
			.slice(0, 16);
		return `nk-${digest}`;
	}
	const trimmedSessionId = cacheSessionId?.trim();
	if (trimmedSessionId) {
		const digest = createHash("sha256")
			.update(`${wireModel}\0sid\0${trimmedSessionId}`)
			.digest("hex")
			.slice(0, 16);
		return `nk-${digest}`;
	}
	if (messages.length === 0) {
		return undefined;
	}
	const anchorMsg =
		messages.find((m) => m.type === "user" && m.content.trim().length > 0) ?? messages[0];
	const raw = anchorMsg?.content ?? "";
	const dynIdx = raw.indexOf("\n\n[dynamic task context]");
	const stable = (dynIdx > 0 ? raw.slice(0, dynIdx) : raw).slice(0, 512);
	if (!stable.trim()) return undefined;
	const digest = createHash("sha256")
		.update(`${wireModel}\0${stable}`)
		.digest("hex")
		.slice(0, 16);
	return `nk-${digest}`;
}

// A fresh OpenRouter account has no credits, so the landing-page quickstart
// ends in "402 Insufficient credits" on the paid default. Point at a free model
// as well, so a new user can try the agent before topping up. Keyed on the
// endpoint: OpenAIProvider.type is "openai" for every compatible provider.
export function withFreeModelHint(message: string, baseUrl: string, model: string, status?: number): string {
	// OpenRouter free model hint
	if (/^https:\/\/openrouter\.ai\//.test(baseUrl) && status === 402 && !model.endsWith(":free")) {
		const free = freeOpenRouterModel();
		if (free) return `${message} · or try a free model: /model ${free} (--model in headless)`;
	}
	return message;
}

export function safeEndpointIdentity(baseUrl: string | URL): string {
	try {
		const url = new URL(String(baseUrl));
		return `${url.protocol}//${url.host}${url.pathname.replace(/\/$/, "")}`;
	} catch {
		return "unavailable";
	}
}

function readHeaderCaseInsensitive(headers: unknown, name: string): string | undefined {
	if (!headers || typeof headers !== "object") return undefined;
	if (typeof (headers as { get?: unknown }).get === "function") {
		const value = (headers as { get(key: string): string | null }).get(name);
		return value ?? undefined;
	}
	const target = name.toLowerCase();
	for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
		if (key.toLowerCase() === target && typeof value === "string") return value;
	}
	return undefined;
}

export function parseRetryAfterMs(rawHeader: string | undefined): number | undefined {
	if (!rawHeader) return undefined;
	const trimmed = rawHeader.trim();
	if (!trimmed) return undefined;
	const seconds = Number(trimmed);
	if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
	const dateMs = Date.parse(trimmed);
	if (Number.isFinite(dateMs)) return Math.max(0, dateMs - Date.now());
	return undefined;
}

// Minimal retry-field extraction. Surfaces the HTTP status so the engine can
// classify a stream-interrupting failure.
export function retryFieldsFromError(err: unknown): {
	status?: number;
	retryable?: boolean;
	retryAfterMs?: number;
} {
	const e = err as {
		status?: unknown;
		headers?: unknown;
		name?: unknown;
	};
	const status = typeof e?.status === "number" ? e.status : undefined;
	// AbortError (user Esc, steering submit, watchdog) is never retryable.
	// Without this the retry layer re-attempts 3 times before surfacing,
	// turning a near-instant abort into a multi-minute stall.
	const retryable =
		typeof e?.name === "string" && e.name === "AbortError"
			? false
			: status === 429 || (typeof status === "number" && status >= 500);
	const ra = readHeaderCaseInsensitive(e?.headers, "retry-after");
	const retryAfterMs = parseRetryAfterMs(ra);
	return { status, retryable, retryAfterMs };
}

export function buildProviderFailureEvent(
	err: unknown,
	providerType: ProviderType,
	baseURL: string,
	model: string,
): CompletionEvent {
	const retry = retryFieldsFromError(err);
	const structured = err as { code?: unknown; type?: unknown };
	const safeCode =
		typeof structured?.code === "string" && /^[A-Za-z0-9_.:-]{1,80}$/.test(structured.code)
			? structured.code
			: undefined;
	const safeType =
		typeof structured?.type === "string" && /^[A-Za-z0-9_.:-]{1,80}$/.test(structured.type)
			? structured.type
			: undefined;
	return {
		type: "error",
		error: withFreeModelHint(
			condenseErrorBody(err instanceof Error ? err.message : String(err)),
			baseURL,
			model,
			retry.status,
		),
		...retry,
		providerFailure: {
			provider: providerType,
			model,
			endpoint: safeEndpointIdentity(baseURL),
			route: "/chat/completions",
			...(retry.status !== undefined && { status: retry.status }),
			retryable: retry.retryable ?? false,
			...(safeCode && { code: safeCode }),
			...(safeType && { errorType: safeType }),
			...(retry.retryAfterMs !== undefined && {
				retryAfterMs: retry.retryAfterMs,
			}),
		},
	};
}

// Models that understand the `reasoning_effort` field on the OpenAI-compatible wire.
// All others silently drop the field to avoid a 400 from providers that reject unknown params.
// GLM-5.3/5.3-flash accept low|high|max only (verified live 2026-08-30: medium -> 400 code 1210);
// older GLMs (5.2 and back) accept the full low|medium|high|max set.
export function supportsReasoningEffort(model: string): boolean {
	return capabilitiesOf(model).effort;
}

// Retained-reasoning capability: only model families whose API EXPLICITLY
// round-trips an assistant `reasoning_content` may receive it. DeepSeek
// thinking mode documents that the prior assistant reasoning_content MUST be
// passed back on the follow-up request (400 otherwise). OpenAI o-series /
// gpt-5.6 chat completions are stateless — reasoning never enters context, and
// strict JSON validation on some hosts (Gemini, Moonshot, MiniMax) rejects
// unknown assistant fields. Keeping this allow-list means every other wire is
// byte-for-byte unchanged.
export function supportsRetainedReasoning(model: string): boolean {
	return capabilitiesOf(model).retainedReasoning;
}

// Reasoning models that reject `max_tokens` and require `max_completion_tokens` instead.
export function useMaxCompletionTokens(model: string): boolean {
	return capabilitiesOf(model).maxCompletionTokens;
}

/**
 * Extract cache-hit token counts from a provider usage chunk. Accepts both the
 * OpenAI-standard `prompt_tokens_details.cached_tokens` and the legacy
 * DeepSeek-native `prompt_cache_hit_tokens`, so cache hits are counted
 * regardless of which shape the upstream returns. Returns undefined when
 * neither is present.
 */
export function extractCacheHit(rawUsage: unknown): number | undefined {
	const u = rawUsage as {
		prompt_cache_hit_tokens?: number;
		prompt_tokens_details?: { cached_tokens?: number };
	};
	const openai = u?.prompt_tokens_details?.cached_tokens;
	const legacy = u?.prompt_cache_hit_tokens;
	return openai ?? legacy;
}

// Models that support prompt caching (cache_control on system message block).
// Geniş allowlist: CLI'de kullandığımız tüm aileler cache alır. cache_control
// OpenAI-uyumlu standart alan; destekleyen sağlayıcı kullanır, GLM/Z.ai context
// caching'i otomatik devreye sokar. Bilinmeyen model cache ALMAZ (katı-şema 400
// riskini önlemek için güvenli varsayılan). Yeni aile eklenince buraya ekle.
function supportsPromptCaching(model: string): boolean {
	const m = modelTail(model).toLowerCase();
	if (m.includes("deepseek-")) return true;
	if (m.includes("claude")) return true;
	if (m.startsWith("o1") || m.startsWith("o3")) return true;
	if (m.includes("gpt-4o") || m.includes("gpt-4.1")) return true;
	// Ollama Cloud'un glm endpoint'i cache_control bloklarını reddediyor
	// (finish_reason "load", usage 0/0) — glm ancak doğrudan Z.ai'de cache'ler.
	if (m.includes("glm")) return false;
	if (m.includes("qwen")) return true;
	if (m.includes("grok")) return true;
	if (m.includes("gemini")) return true;
	if (m.includes("kimi") || m.includes("moonshot")) return true;
	if (m.includes("mistral") || m.includes("mixtral")) return true;
	if (m.includes("llama")) return true;
	return false;
}

// Build system message with cache_control for supported models.
export function systemMessage(
	text: string,
	model: string,
): { role: "system"; content: string | { type: "text"; text: string; cache_control?: { type: "ephemeral" } }[] } {
	if (!supportsPromptCaching(model)) return { role: "system", content: text };
	return {
		role: "system",
		content: [{ type: "text", text, cache_control: { type: "ephemeral" } }],
	};
}

// Only the first message may carry the system role: Qwen chat templates reject
// any later one with 400 "System message must be at the beginning." Engine
// notices in the middle of the history go as user text instead, as the
// Anthropic path already does.
export function demoteLateSystemMessages(
	messages: ChatCompletionMessageParam[],
): ChatCompletionMessageParam[] {
	return messages.map((m, i) =>
		i > 0 && m.role === "system" ? { role: "user", content: m.content } : m,
	);
}

// Models whose chat template lacks a tools block (e.g. raw GGUFs imported into
// Ollama without a tool-aware template: DeepHat/DeepHat-V1-7B:latest,
// hf.co/mradermacher/Huihui-Qwen3-8B-abliterated-v2-GGUF:Q4_K_M) fail at
// chat.completions.create with HTTP 400 "<model> does not support tools".
// Remember `(baseURL, wireModel)` in-memory after the first 400 and retry/send
// without `tools`/`tool_choice` so chat and existing parseTextToolMarkup
// (<invoke>) continue working seamlessly.
const toolUnsupportedModels = new Set<string>();

export function toolSupportKey(baseURL: string, wireModel: string): string {
	return `${baseURL}::${wireModel}`;
}

export function hasToolUnsupportedMark(key: string): boolean {
	return toolUnsupportedModels.has(key);
}

export function markToolUnsupported(key: string): void {
	toolUnsupportedModels.add(key);
}

export function isToolsUnsupportedError(err: unknown): boolean {
	const msg = err instanceof Error ? err.message : String(err ?? "");
	return /does not support tools/i.test(msg);
}

export function clearToolUnsupportedCacheForTest(): void {
	toolUnsupportedModels.clear();
}

export function isLocalOllamaEndpoint(baseURL: string | undefined): boolean {
	if (!baseURL) return false;
	try {
		const u = new URL(baseURL);
		const isLoopback =
			u.hostname === "localhost" ||
			u.hostname === "127.0.0.1" ||
			u.hostname === "::1";
		return isLoopback && (u.port === "11434" || u.port.startsWith("1143"));
	} catch {
		return false;
	}
}

export function sanitizeMessagesForToolless(
	messages: CompletionRequest["messages"],
): CompletionRequest["messages"] {
	const out: CompletionRequest["messages"] = [];
	for (const m of messages) {
		if (m.type === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
			const callsSummary = m.toolCalls
				.map((tc) => `[tool_call ${tc.name}(${JSON.stringify(tc.input)})]`)
				.join("\n");
			const text = [m.content, callsSummary].filter(Boolean).join("\n");
			if (text) out.push({ type: "assistant", content: text, thinking: m.thinking });
			continue;
		}
		if (m.type === "tool_result") {
			out.push({
				type: "user",
				content: `[tool_result ${m.toolName ?? m.toolCallId}]: ${m.content}`,
				...(m.images ? { images: m.images } : {}),
			});
			continue;
		}
		out.push(m);
	}
	return out;
}

export function stripInjectedUserContextForLocal(
	messages: CompletionRequest["messages"],
): CompletionRequest["messages"] {
	return messages.map((m) => {
		if (m.type !== "user" || typeof m.content !== "string") return m;
		let text = m.content;
		for (const marker of [
			"\n\n[standing user preferences,",
			"\n\n[dynamic task context]\n",
			"\n\n[turn boundary]\n",
		]) {
			const idx = text.indexOf(marker);
			if (idx >= 0) text = text.slice(0, idx);
		}
		return text === m.content ? m : { ...m, content: text };
	});
}

function toImageUrlPart(img: ImageContent): ChatCompletionContentPart {
	return {
		type: "image_url",
		image_url: { url: `data:${img.mediaType};base64,${img.data}` },
	};
}

export function toOpenAIMessages(
	messages: CompletionRequest["messages"],
	model?: string,
	opts?: { retainReasoning?: boolean },
): ChatCompletionMessageParam[] {
	// Retained reasoning: only wire families whose API round-trips the field
	// may receive it. DeepSeek thinking mode REQUIRES the prior assistant
	// reasoning_content on the follow-up call (otherwise 400 "must be passed
	// back"); OpenAI / o-series chat completions are stateless (reasoning is
	// never part of context per official docs), GLM/Kimi/MiniMax strict
	// validation REJECTS unknown assistant fields. OpenRouter routes across
	// stateless providers where replaying giant reasoning_content breaks KV-cache
	// prefixes, so callers targeting OpenRouter disable round-tripping there.
	const roundTripReasoning = (opts?.retainReasoning ?? true) && supportsRetainedReasoning(model ?? "");
	const result: ChatCompletionMessageParam[] = [];
	let pendingVisual: ChatCompletionContentPart[] = [];
	const flushVisual = (): void => {
		if (pendingVisual.length === 0) return;
		result.push({ role: "user", content: pendingVisual });
		pendingVisual = [];
	};
	for (const m of messages) {
		if (m.type !== "tool_result") flushVisual();
		switch (m.type) {
			case "system":
				result.push({ role: "system", content: m.content });
				break;
			case "user":
				if (m.images && m.images.length > 0) {
					// OpenAI-compatible vision: text + image_url data-URI parts.
					const parts: ChatCompletionContentPart[] = [];
					if (m.content) parts.push({ type: "text", text: m.content });
					for (const img of m.images) parts.push(toImageUrlPart(img));
					result.push({ role: "user", content: parts });
				} else {
					result.push({ role: "user", content: m.content });
				}
				break;
			case "assistant": {
				const toolCalls =
					m.toolCalls?.map((tc) => ({
						id: tc.id,
						type: "function" as const,
						function: { name: tc.name, arguments: JSON.stringify(tc.input) },
						// Gemini 3.x requires the captured thought signature on the
						// replayed tool call; other hosts ignore extra_content.
						...(tc.thoughtSignature
							? {
									extra_content: {
										google: { thought_signature: tc.thoughtSignature },
									},
								}
							: {}),
					})) ?? [];
				result.push({
					role: "assistant",
					content: m.content || null,
					tool_calls: toolCalls.length > 0 ? toolCalls : undefined,
					// Retained reasoning round-trip (see supportsRetainedReasoning):
					// only deepseek/qwen families get the field back; everyone else
					// is byte-for-byte unchanged. TypeScript-clean via spread.
					...(roundTripReasoning && m.thinking
						? { reasoning_content: m.thinking }
						: {}),
				});
				break;
			}
			case "tool_result":
				result.push({
					role: "tool",
					tool_call_id: m.toolCallId,
					// OpenAI's tool message has no is_error field (unlike Anthropic's
					// tool_result block), so a failed tool call would otherwise look
					// identical to a successful one and the model could not decide whether
					// to retry or abandon. Encode the error signal into the content so the
					// OpenAI-compatible model still sees that the call failed.
					content: m.isError ? `[tool error] ${m.content}` : m.content,
				});
				if (m.images?.length) {
					pendingVisual.push({
						type: "text",
						text: `Visual evidence attached to ${m.toolName} result:`,
					});
					for (const img of m.images) pendingVisual.push(toImageUrlPart(img));
				}
				break;
		}
	}
	flushVisual();
	return result;
}

export function toOpenAITool(tool: ToolDefinition): ChatCompletionTool {
	return {
		type: "function",
		function: {
			name: tool.name,
			description: tool.description,
			parameters: tool.parametersJsonSchema,
		},
	};
}

export interface OpenAIRequestOptions {
	providerType: ProviderType;
	baseURL: string;
	configEffort?: CompletionRequest["reasoningEffort"];
	providerRouting?: Record<string, unknown>;
}

export interface PreparedOpenAIWire {
	wireModel: string;
	localDaemon: boolean;
	noToolsKey: string;
	activeTools: ChatCompletionTool[] | undefined;
	effectiveSystemPrompt: string;
	effort: CompletionRequest["reasoningEffort"];
	buildBody(toolsForCall: ChatCompletionTool[] | undefined): ChatCompletionCreateParamsStreaming;
}

/** Resolve wire model, toollist fallback state, system prompt, and body builder for one completion call. */
export function prepareOpenAIWire(
	request: CompletionRequest,
	options: OpenAIRequestOptions,
): PreparedOpenAIWire {
	// request.model may carry a namespaced Ollama or custom-provider id when it
	// flows from the TUI's model state; the endpoint needs the wire name.
	const customMatch = matchCustomProvider(request.model);
	const compatibleModel = customMatch
		? customMatch.wireModel
		: openAICompatibleWireModel(request.model);
	const wireModel =
		options.providerType === "deepseek" &&
		(compatibleModel === "deepseek-v4.1-flash" || compatibleModel === "deepseek-v4-flash-vision-exp")
			? "deepseek-flash"
			: compatibleModel;
	const localDaemon = isLocalOllamaEndpoint(options.baseURL);
	const noToolsKey = toolSupportKey(options.baseURL, wireModel);
	// Local Ollama daemon on an 8 GB machine: sending 20+ tool schemas + the
	// 14,000-token Nakata system prompt pushes prompt prefill to ~17,500 tokens
	// (>90s before the first token on 4B/8B GGUFs) and immediately 400s on any
	// raw GGUF whose template lacks a tools block. Keep local daemon calls
	// lightweight and tool-schema-free so local GGUFs answer in 1–2s.
	const activeTools =
		!localDaemon && !hasToolUnsupportedMark(noToolsKey) && request.tools.length > 0
			? request.tools.map(toOpenAITool)
			: undefined;
	const effectiveSystemPrompt =
		localDaemon && (request.systemPrompt?.length ?? 0) > 1_200
			? LOCAL_OLLAMA_SYSTEM_PROMPT
			: request.systemPrompt;
	// DeepSeek's thinking models only accept tool_choice "auto" (required /
	// none both 400 with "Thinking mode does not support this tool_choice").
	// Fall back to auto so scratchpad/benchmark flows degrade gracefully
	// instead of erroring; other hosts keep the requested policy.
	const wireToolChoice =
		request.toolChoice &&
		request.toolChoice !== "auto" &&
		options.baseURL.includes("api.deepseek.com")
			? "auto"
			: request.toolChoice;
	// Per-request effort overrides the config baseline; both fall through to
	// undefined when unset (field is then omitted from the wire request).
	const effort = request.reasoningEffort ?? options.configEffort;

	const buildBody = (
		toolsForCall: ChatCompletionTool[] | undefined,
	): ChatCompletionCreateParamsStreaming => {
		const baseMessages = localDaemon
			? stripInjectedUserContextForLocal(request.messages)
			: request.messages;
		const preparedMessages = toolsForCall
			? sanitizeToolPairing(baseMessages)
			: sanitizeMessagesForToolless(baseMessages);
		return {
			model: wireModel,
			...(useMaxCompletionTokens(wireModel)
				? { max_completion_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS }
				: { max_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS }),
			messages: demoteLateSystemMessages([
				// Ollama Cloud rejects an empty system message with a silent
				// finish_reason "load" (0/0 usage); omit it when empty.
				...(effectiveSystemPrompt?.trim()
					? [systemMessage(effectiveSystemPrompt, wireModel)]
					: []),
				...toOpenAIMessages(preparedMessages, wireModel, {
					retainReasoning: !(
						options.baseURL &&
						(/^https:\/\/openrouter\.ai\//.test(options.baseURL) ||
							isNakataGoGatewayUrl(options.baseURL)) &&
						modelTail(wireModel).startsWith("deepseek-")
					),
				}),
			]),
			...(toolsForCall ? { tools: toolsForCall } : {}),
			...(toolsForCall && wireToolChoice ? { tool_choice: wireToolChoice } : {}),
			temperature: request.temperature,
			// Gate: only send reasoning_effort for models that accept it.
			// Unknown fields cause a 400 on providers like GLM, Gemini, Moonshot.
			// "max" maps to "high" (the wire's highest tier on DeepSeek/OpenAI).
			// gpt-5.6-* / o-series require "none" when tools are present,
			// otherwise tool calls fail with 400 in /v1/chat/completions.
			// GLM-5.3 family: "medium" is rejected server-side, mapped to "low".
			// On OpenRouter DeepSeek, cap "low" effort with reasoning.max_tokens=512
			// rather than open-ended reasoning_effort="low" (several OpenRouter
			// upstreams otherwise emit 1k-8k thinking tokens at low effort, while
			// too tight a cap risks mid-thought truncation on non-trivial edits).
			...(toolsForCall && useMaxCompletionTokens(wireModel)
				? { reasoning_effort: "none" as const }
				: /^https:\/\/openrouter\.ai\//.test(options.baseURL) &&
					  effort === "low" &&
					  modelTail(wireModel).startsWith("deepseek-")
					? { reasoning: { max_tokens: 512 } }
					: effort && supportsReasoningEffort(wireModel)
						? { reasoning_effort: resolveWireEffort(effort, wireModel, options.baseURL) }
						: {}),
			stream: true,
			// OpenAI/DeepSeek only stream usage when this is set; it arrives on a
			// trailing choices-less chunk after finish_reason.
			stream_options: { include_usage: true },
			// Pin OpenRouter multi-turn sessions (and warm Turn-1 static prefixes)
			// to a sticky KV-cache replica. Omit per-session session_id on direct
			// OpenRouter when anchored by static system prompt so concurrent runs
			// converge on the same warm provider without Turn-1 scattering.
			...(() => {
				const cacheKey = openRouterCacheKey(
					options.baseURL,
					wireModel,
					request.messages,
					request.cacheSessionId,
					effectiveSystemPrompt,
				);
				if (!cacheKey) return {};
				const sharedPrefixRoute =
					/^https:\/\/openrouter\.ai\//.test(options.baseURL) &&
					Boolean(effectiveSystemPrompt?.trim());
				return sharedPrefixRoute
					? { prompt_cache_key: cacheKey }
					: { session_id: cacheKey, prompt_cache_key: cacheKey };
			})(),
			// Pass through OpenRouter provider routing rules (e.g. only/order/allow_fallbacks)
			// configured on a custom-providers.json entry (per-model override first,
			// preserved across prefix stripping, or matched for bare OpenRouter slugs).
			...(() => {
				const routing =
					customMatch?.providerRouting ??
					customMatch?.config.provider ??
					options.providerRouting ??
					matchOpenRouterModelRouting(options.baseURL, wireModel);
				return routing ? { provider: routing } : {};
			})(),
		};
	};

	return {
		wireModel,
		localDaemon,
		noToolsKey,
		activeTools,
		effectiveSystemPrompt,
		effort,
		buildBody,
	};
}
