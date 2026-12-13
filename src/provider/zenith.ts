// Responses-API-wire provider (input[]/output[] with function_call blocks).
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
import { responsesReasoningText } from "./reasoning.ts";
import { collectCompletionText } from "./stream-collect.ts";
import { mark as ttftMark } from "../telemetry/latency-probe.ts";

type ResponsesInputContentPart =
	| { type: "input_text" | "output_text"; text: string }
	| { type: "input_image"; image_url: string };

type ResponsesInputItem =
	| { role: "user" | "assistant"; content: ResponsesInputContentPart[] }
	| { type: "function_call"; call_id: string; name: string; arguments: string }
	| { type: "function_call_output"; call_id: string; output: string };

const PROVIDER_TIMEOUT_MS = 10 * 60_000;
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const MAX_TOOL_ARGUMENT_CHARS = 8 * 1024 * 1024;

function toWireEffort(effort: string, model: string): string {
	const normalized = model.toLowerCase();
	// kie.ai gpt-6 family (astra/sol/luna) supports effort up to "max" (verified
	// live 2026-09-26 via /codex/v1/models: supported_reasoning_levels low..max).
	if (
		normalized.includes("astra") ||
		normalized.startsWith("gpt-5-6-") ||
		normalized.startsWith("gpt-6-")
	) {
		if (effort === "ultracode") return "max";
		return effort;
	}
	if (effort === "max" || effort === "xhigh" || effort === "ultracode") {
		return "high";
	}
	return effort;
}

function toResponsesInput(messages: ConversationMessage[]): ResponsesInputItem[] {
	const items: ResponsesInputItem[] = [];
	let pendingVisual: ResponsesInputContentPart[] = [];
	const flushVisual = (): void => {
		if (pendingVisual.length === 0) return;
		items.push({ role: "user", content: pendingVisual });
		pendingVisual = [];
	};
	for (const message of sanitizeToolPairing(messages)) {
		if (message.type !== "tool_result") flushVisual();
		switch (message.type) {
			case "user": {
				const content: ResponsesInputContentPart[] = [
					{ type: "input_text", text: message.content },
				];
				for (const image of message.images ?? []) {
					content.push({
						type: "input_image",
						image_url: `data:${image.mediaType};base64,${image.data}`,
					});
				}
				items.push({ role: "user", content });
				break;
			}
			case "assistant":
				if (message.content) {
					items.push({
						role: "assistant",
						content: [{ type: "output_text", text: message.content }],
					});
				}
				for (const toolCall of message.toolCalls ?? []) {
					items.push({
						type: "function_call",
						call_id: toolCall.id,
						name: toolCall.name,
						arguments: JSON.stringify(toolCall.input),
					});
				}
				break;
			case "tool_result":
				items.push({
					type: "function_call_output",
					call_id: message.toolCallId,
					output: message.isError
						? `[tool error] ${message.content}`
						: message.content,
				});
				if (message.images?.length) {
					pendingVisual.push({ type: "input_text", text: "Visual evidence attached to " + message.toolName + " result:" });
					for (const img of message.images) pendingVisual.push({ type: "input_image", image_url: "data:" + img.mediaType + ";base64," + img.data });
				}
				break;
			case "system":
				break;
		}
	}
	flushVisual();
	return items;
}

function toResponsesTool(tool: ToolDefinition) {
	return {
		type: "function" as const,
		name: tool.name,
		description: tool.description,
		parameters: tool.parametersJsonSchema,
	};
}

interface ResponsesOutputTextPart {
	type: string;
	text?: string;
}

interface ResponsesOutputItem {
	type: string;
	content?: ResponsesOutputTextPart[];
	summary?: unknown;
	name?: string;
	arguments?: string;
	call_id?: string;
	phase?: string;
}

interface ResponsesBody {
	model: string;
	/** Semantic turn signal on the Responses wire. Some Responses-compatible hosts
	 * omit it; absence must remain unknown rather than being coerced to true. */
	end_turn?: boolean;
	output?: ResponsesOutputItem[];
	usage?: {
		input_tokens?: number;
		output_tokens?: number;
		input_tokens_details?: { cached_tokens?: number };
	};
	error?: { message?: string };
}

function isAbortError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		(error as { name?: unknown }).name === "AbortError"
	);
}

async function boundedJson(response: Response): Promise<ResponsesBody> {
	const declared = Number(response.headers.get("content-length") ?? "0");
	if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
		throw new Error("zenith provider response too large");
	}
	const text = await response.text();
	if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) {
		throw new Error("zenith provider response too large");
	}
	let value: unknown;
	try {
		value = JSON.parse(text) as unknown;
	} catch {
		throw new Error("zenith provider returned invalid JSON");
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("zenith provider response must be an object");
	}
	return value as ResponsesBody;
}

function outputItemEvents(item: ResponsesOutputItem): CompletionEvent[] {
	if (item.type === "message") {
		const text = (Array.isArray(item.content) ? item.content : [])
			.map((part) => (typeof part?.text === "string" ? part.text : ""))
			.join("");
		if (!text) return [];
		return [{ type: item.phase === "commentary" ? "thinking" : "text", content: text }];
	}
	if (item.type === "function_call") {
		const argumentsText = item.arguments ?? "{}";
		if (argumentsText.length > MAX_TOOL_ARGUMENT_CHARS) {
			return [{ type: "error", error: "zenith tool-call arguments exceeded safety limit", retryable: false }];
		}
		let input: Record<string, unknown> = {};
		try {
			const parsed: unknown = JSON.parse(argumentsText);
			if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) input = parsed as Record<string, unknown>;
		} catch {
			/* invalid JSON -> {} */
		}
		const toolCall: ToolCall = { id: item.call_id ?? "", name: item.name ?? "", input };
		return [{ type: "tool_call", toolCall }];
	}
	if (item.type === "reasoning") {
		const text = responsesReasoningText(item);
		return text ? [{ type: "thinking", content: text }] : [];
	}
	return [];
}

async function* decodeSse(response: Response): AsyncGenerator<Record<string, unknown>> {
	if (!response.body) throw new Error("zenith provider returned an empty SSE body");
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	let bytes = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		bytes += value.byteLength;
		if (bytes > MAX_RESPONSE_BYTES) throw new Error("zenith provider response too large");
		buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
		for (;;) {
			const split = buffer.indexOf("\n\n");
			if (split < 0) break;
			const frame = buffer.slice(0, split);
			buffer = buffer.slice(split + 2);
			const data = frame.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
			if (!data || data === "[DONE]") continue;
			let parsed: unknown;
			try { parsed = JSON.parse(data); } catch { throw new Error("zenith provider returned invalid SSE JSON"); }
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) yield parsed as Record<string, unknown>;
		}
	}
	buffer += decoder.decode();
}

export class ZenithProvider implements LLMProvider {
	readonly type: ProviderType = "zenith";
	readonly model: string;
	private readonly apiKey: string;
	private readonly baseUrl: string;
	private readonly configEffort?: CompletionRequest["reasoningEffort"];

	constructor(config: ProviderConfig) {
		this.model = config.model;
		this.apiKey = config.apiKey;
		this.baseUrl = (config.baseUrl ?? "").replace(/\/+$/, "");
		this.configEffort = config.reasoningEffort;
	}

	async *complete(request: CompletionRequest): AsyncGenerator<CompletionEvent> {
		const ttftMeta = {
			provider: this.type,
			model: request.model,
			endpoint: this.baseUrl,
			streaming: true,
		};
		try {
			ttftMark("dispatch_start", ttftMeta);
			const body: Record<string, unknown> = {
				model: request.model,
				instructions: request.systemPrompt,
				input: toResponsesInput(request.messages),
				// response.completed carries semantic `end_turn` on
				// the SSE wire. JSON/non-stream mode often omits that distinction.
				stream: true,
			};
			if (request.tools?.length) body.tools = request.tools.map(toResponsesTool);
			if (request.tools.length > 0 && request.toolChoice) body.tool_choice = request.toolChoice;
			const effort = request.reasoningEffort ?? this.configEffort;
			if (effort) body.reasoning = { effort: toWireEffort(effort, request.model) };

			ttftMark("request_sent", ttftMeta);
			const timeoutSignal = AbortSignal.timeout(PROVIDER_TIMEOUT_MS);
			const signal = request.signal ? AbortSignal.any([request.signal, timeoutSignal]) : timeoutSignal;
			const response = await fetch(`${this.baseUrl}/responses`, {
				method: "POST",
				headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json" },
				body: JSON.stringify(body),
				signal,
			});
			ttftMark("stream_open", ttftMeta);

			if (!response.ok) {
				const raw = (await response.text()).slice(0, 2_000);
				let message = raw || `HTTP ${response.status}`;
				try {
					const parsed = JSON.parse(raw) as { error?: { message?: string } };
					message = parsed.error?.message ?? message;
				} catch { /* keep bounded raw error */ }
				yield { type: "error", error: message, status: response.status, retryable: response.status === 429 || response.status >= 500 };
				return;
			}

			const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
			if (contentType.includes("text/event-stream")) {
				let sawEvent = false;
				let fallbackText = "";
				for await (const frame of decodeSse(response)) {
					const type = typeof frame.type === "string" ? frame.type : "";
					if (type === "response.output_text.delta") {
						if (typeof frame.delta === "string") fallbackText += frame.delta;
						continue;
					}
					if (type === "response.output_item.done") {
						const item = frame.item;
						if (item && typeof item === "object" && !Array.isArray(item)) {
							for (const event of outputItemEvents(item as ResponsesOutputItem)) {
								if (event.type === "error") { yield event; return; }
								sawEvent = true;
								yield event;
							}
						}
						continue;
					}
					if (type === "response.failed" || type === "response.incomplete") {
						const responseBody = frame.response;
						const detail = responseBody && typeof responseBody === "object" && !Array.isArray(responseBody)
							? responseBody as Record<string, unknown> : {};
						const error = detail.error && typeof detail.error === "object" && !Array.isArray(detail.error)
							? (detail.error as { message?: unknown }).message : undefined;
						yield { type: "error", error: typeof error === "string" ? error : `zenith provider ${type}`, retryable: type === "response.failed" };
						return;
					}
					if (type !== "response.completed") continue;

					const rawCompleted = frame.response;
					const data = rawCompleted && typeof rawCompleted === "object" && !Array.isArray(rawCompleted)
						? rawCompleted as ResponsesBody : ({} as ResponsesBody);
					if (!sawEvent) {
						for (const item of Array.isArray(data.output) ? data.output : []) {
							for (const event of outputItemEvents(item)) {
								if (event.type === "error") { yield event; return; }
								sawEvent = true;
								yield event;
							}
						}
						if (!sawEvent && fallbackText) { sawEvent = true; yield { type: "text", content: fallbackText }; }
					}
					if (!sawEvent) { yield { type: "error", error: "zenith provider returned no usable output", retryable: true }; return; }
					const cacheHit = data.usage?.input_tokens_details?.cached_tokens;
					ttftMark("stream_end", { ...ttftMeta, inputTokens: data.usage?.input_tokens, outputTokens: data.usage?.output_tokens, cachedTokens: cacheHit });
					yield {
						type: "done",
						stopReason: "end_turn",
						...(typeof data.end_turn === "boolean" ? { endTurn: data.end_turn } : {}),
						usage: { input: data.usage?.input_tokens ?? 0, output: data.usage?.output_tokens ?? 0, ...(cacheHit !== undefined ? { cacheHit } : {}) },
					};
					return;
				}
				yield { type: "error", error: "zenith SSE ended before response.completed", retryable: true };
				return;
			}

			// Compatibility fallback for hosts/tests that answer the same Responses
			// request as application/json even when stream=true.
			const data = await boundedJson(response);
			if (data.error) { yield { type: "error", error: data.error.message?.slice(0, 2_000) ?? "zenith provider error", retryable: false }; return; }
			let sawEvent = false;
			for (const item of Array.isArray(data.output) ? data.output : []) {
				for (const event of outputItemEvents(item)) {
					if (event.type === "error") { yield event; return; }
					sawEvent = true;
					yield event;
				}
			}
			if (!sawEvent) { yield { type: "error", error: "zenith provider returned no usable output", retryable: true }; return; }
			const cacheHit = data.usage?.input_tokens_details?.cached_tokens;
			ttftMark("stream_end", { ...ttftMeta, inputTokens: data.usage?.input_tokens, outputTokens: data.usage?.output_tokens, cachedTokens: cacheHit });
			yield {
				type: "done",
				stopReason: "end_turn",
				...(typeof data.end_turn === "boolean" ? { endTurn: data.end_turn } : {}),
				usage: { input: data.usage?.input_tokens ?? 0, output: data.usage?.output_tokens ?? 0, ...(cacheHit !== undefined ? { cacheHit } : {}) },
			};
		} catch (error: unknown) {
			ttftMark("stream_end", { ...ttftMeta, note: "error" });
			yield { type: "error", error: error instanceof Error ? error.message : String(error), retryable: !isAbortError(error) };
		}
	}

	async completeSync(request: CompletionRequest): Promise<string> {
		return collectCompletionText(this.complete(request), {
			errorFallback: "zenith provider stream error",
		});
	}

	async healthCheck(): Promise<boolean> {
		return Boolean(this.apiKey && this.baseUrl);
	}

	async listModels(): Promise<string[]> {
		return [this.model];
	}
}
