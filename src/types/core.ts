// Svelka core types: provider-neutral.

/** One inline image attached to a user turn. data is base64, no data: prefix. */
export interface ImageContent {
	/** MIME type, e.g. "image/png", "image/jpeg", "image/webp", "image/gif". */
	mediaType: string;
	/** Base64-encoded image bytes (no "data:...;base64," prefix). */
	data: string;
}
export interface UserMessage {
	type: "user";
	content: string;
	/** Optional inline images (vision). The TUI fills this; providers map it to
	 * their wire format. Models without vision simply never receive a non-empty one. */
	images?: ImageContent[];
}
export interface AssistantMessage {
	type: "assistant";
	content: string;
	thinking?: string;
	/** Anthropic extended-thinking `signature_delta` for the `thinking` block.
	 *  Anthropic requires thinking blocks to round-trip verbatim (signature
	 *  included) while a tool-use continuation is open; an unsigned block is a
	 *  guaranteed 400, so providers drop it rather than send it bare. Only
	 *  Anthropic-family adapters set this; other providers ignore it. */
	thinkingSignature?: string;
	toolCalls?: ToolCall[];
	/** Optional narrated-activity metadata (see ActivitySegment). Present only on
	 *  turns that produced narration; absent on old records (backward
	 *  compatible). Display/resume metadata only — providers pick their own wire
	 *  fields, so this never reaches the API. */
	activity?: { segments: ActivitySegment[] };
}

/**
 * Deterministic activity phase for the narration stream (the factual spine).
 * The phase is DERIVED from observable tool events (tool categories + error
 * results), never from model claims or prose, so it stays honest: it describes
 * what category of work the agent is doing, not why.
 */
export type ActivityPhase =
	| "investigating"
	| "implementing"
	| "verifying"
	| "recovering"
	| "finalizing";

/** One first-class narration segment in a persisted assistant turn. `start`/
 *  `end` index the turn's `content` string; the narration message text is
 *  content.slice(start, end). First-class ordered segments (not char ranges
 *  re-derived heuristically) so resume/replay reproduce the same semantics:
 *  a narration span renders as an activity row and is NEVER re-rendered as
 *  answer body text (no duplicate rendering). */
export interface ActivitySegment {
	/** Persisted public narration text. New records use this first-class value so
	 * replay does not depend on offsets into a redacted/merged assistant body. */
	text?: string;
	/** Legacy fallback offsets for records written before first-class text segments. */
	start?: number;
	end?: number;
	phase?: ActivityPhase;
	importance?: "major" | "quiet";
}
export interface SystemMessage { type: "system"; content: string; }
export interface ToolResultMessage {
	type: "tool_result";
	toolCallId: string;
	toolName: string;
	content: string;
	isError?: boolean;
	images?: ImageContent[];
}
export type ConversationMessage = (
	| UserMessage
	| AssistantMessage
	| SystemMessage
	| ToolResultMessage
) & {
	/** Present on records loaded from the JSONL/SQLite session stores. */
	timestamp?: string | number;
};

export interface ToolCall {
	id: string;
	name: string;
	input: Record<string, unknown>;
	/** Gemini 3.x thought signature captured from the tool-call delta
	 *  (extra_content.google.thought_signature). Must be echoed back on the
	 *  assistant tool_calls wire object or the next turn fails with 400
	 *  INVALID_ARGUMENT ("Function call is missing a thought_signature").
	 *  OpenAI/Anthropic hosts ignore it. */
	thoughtSignature?: string;
	/** Set by a provider adapter when the streamed tool arguments could not be
	 *  parsed as a JSON object. The engine must NOT execute such a call (its
	 *  `input` is empty and an empty-input run could silently succeed); it
	 *  answers with a synthetic error tool_result so the model re-issues a
	 *  well-formed call instead of the turn quietly proceeding on garbage. */
	argsError?: string;
	/** Provider/model that produced this call after retry or fallback routing.
	 * Runtime provenance only: provider adapters deliberately do not serialize it
	 * back onto API tool-call wire objects. */
	runtimeModel?: string;
	runtimeProvider?: ProviderType;
}

// Multi-provider: OpenAI-compatible hosts (openai/deepseek/custom) plus the
// Anthropic Messages wire ("anthropic"), which drives the MiniMax /anthropic
// endpoint and the Anthropic family. "minimax" is kept as a distinct label but
// routes over the Anthropic wire (its configured endpoint speaks that protocol).
export type ProviderType =
	| "openai"
	| "deepseek"
	| "minimax"
	| "anthropic"
	| "glm"
	| "gemini"
	| "openrouter"
	| "moonshot"
	| "ollama"
	| "nvidia"
	| "cloudflare"
	| "oauth"
	| "xai"
	| "groq"
	| "refuseless"
	| "custom";

export type ProviderTransport = "openai-chat" | "anthropic-messages" | "responses" | "oauth" | "evolution-broker";
export type CredentialSource = "profile" | "env" | "keystore" | "gateway-oauth" | "local-keyless" | "missing" | "opaque";

export interface RoutePlan {
	model: string;
	provider: ProviderType;
	endpoint?: string;
	transport: ProviderTransport;
	credentialSource: CredentialSource;
	explicit: boolean;
}

export interface ProviderConfig {
	type: ProviderType;
	apiKey: string;
	baseUrl?: string;
	model: string;
	maxTokens?: number;
	temperature?: number;
	/** Reasoning effort forwarded to the provider's reasoning knob when supported. */
	reasoningEffort?: "low" | "medium" | "high" | "xhigh" | "max" | "ultracode";
	/** True when the user EXPLICITLY selected this deployment (the /model picker or
	 * `/model <id>`). An explicit selection must not be silently backed by a
	 * cross-provider fallback: createProviderChain drops fallbacks whose provider
	 * type differs from this primary, so an NVIDIA choice can never fall through to
	 * Ollama. Same-provider failover (credential/model) is unaffected. */
	explicit?: boolean;
	/** Custom OpenRouter provider routing rules preserved across prefix stripping. */
	providerRouting?: Record<string, unknown>;
	/** Immutable routing decision made at model-selection time. Downstream layers
	 * consume this provenance; they must not re-detect provider identity. */
	route?: Readonly<RoutePlan>;
}

export interface ToolDefinition {
	name: string;
	description: string;
	/** JSON Schema of the tool input, sent to the model verbatim. */
	parametersJsonSchema: Record<string, unknown>;
}

export interface CompletionRequest {
	model: string;
	systemPrompt: string;
	messages: ConversationMessage[];
	tools: ToolDefinition[];
	maxTokens: number;
	temperature?: number;
	/** Tool selection policy forwarded to the wire when tools are present.
	 *  "required" forces a tool call (benchmark/scratchpad flows); "none"
	 *  suppresses tools for this request; "auto" (default) lets the model
	 *  decide. */
	toolChoice?: "auto" | "required" | "none";
	/** Provider-neutral reasoning effort: low | medium | high | xhigh | max | ultracode.
	 *  "ultracode" is one tier above "max": maximum budget + tripled token cap +
	 *  workflow patterns. Each provider maps this to its own wire knob; providers
	 *  /models that do not support a reasoning-effort field ignore it entirely. */
	reasoningEffort?: "low" | "medium" | "high" | "xhigh" | "max" | "ultracode";
	signal?: AbortSignal;
	/** Whether this request is a background prompt-cache keepalive ping.
	 *  Adapters and cache-guard treat this as ephemeral (does not advance
	 *  conversation state or trigger cache-break alarms). */
	isKeepalive?: boolean;
	/** Optional stable conversation/session identifier for provider sticky cache
	 *  routing and cache-guard isolation across concurrent sessions. */
	cacheSessionId?: string;
}

/** Safe identity for an HTTP provider failure. Never includes credentials,
 * request payloads, headers, or endpoint query strings. */
export interface ProviderFailure {
	provider: ProviderType;
	model: string;
	endpoint: string;
	route: string;
	status?: number;
	retryable: boolean;
	retryAfterMs?: number;
	/** Safe machine-readable provider error classification; never raw payload text. */
	code?: string;
	errorType?: string;
}

export interface TokenUsage { input: number; output: number; cacheHit?: number; cacheMiss?: number; }

export interface CompletionEvent {
	type:
		| "retry_wait"
		| "text"
		| "thinking"
		| "tool_call"
		| "tool_progress"
		| "done"
		| "error";
	content?: string;
	/** Anthropic `signature_delta` carried on a thinking-typed event when the
	 *  thinking block seals. Engine collects it onto the assistant message so
	 *  the next request can round-trip the signed thinking block. */
	thinkingSignature?: string;
	toolCall?: ToolCall;
	/** Streamed while a tool call's arguments are still accumulating (before the
	 *  call is sealed). Lets the UI show a live "writing N chars" indicator so a
	 *  large Edit/Write does not look frozen while its args stream. */
	toolProgress?: { name: string; chars: number; index: number };
	error?: string;
	stopReason?: string;
	/** Semantic turn-completion signal, distinct from transport completion.
	 * `false` means the provider/model explicitly requests another sampling pass
	 * in the same user task. `true` means it considers its turn complete.
	 * Undefined means the wire cannot express this distinction; the engine then
	 * falls back to its stop-hook policy. Mirrors the Responses `end_turn` field. */
	endTurn?: boolean;
	/** Some providers report ordinary input separately from cache writes.
	 * Both are already included in input. Only combine them for the CLI miss count. */
	usage?: TokenUsage & { uncachedInput?: number };
	status?: number;
	retryable?: boolean;
	retryAfterMs?: number;
	/** Terminal orchestration marker: a fallback chain already tried every
	 * provider/model for this clean failure. Outer retry layers must not replay
	 * the whole chain again, even if the raw adapter error normally looks transient. */
	retryExhausted?: boolean;
	/** Why a retry/wait frame was emitted. Provider-slot waits are local queue
	 * backpressure, not a failed network request. */
	waitReason?: "provider_slot";
	providerFailure?: ProviderFailure;
}
