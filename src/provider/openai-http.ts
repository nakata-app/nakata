// Minimal OpenAI-compatible HTTP + SSE client (hand-rolled, zero SDK dependency).
//
// Replaces the 236-file / 1.38 MiB `openai` npm SDK: Nakata's OpenAIProvider only
// calls `POST /chat/completions` (streaming SSE) and `GET /models`. Calling
// `globalThis.fetch` at request time preserves full compatibility with fetch-stub
// unit tests and matches `src/provider/anthropic.ts`.

import { createIdleTimedReader } from "./stream-idle-timeout.ts";

export interface ChatCompletionContentPartText {
	type: "text";
	text: string;
	cache_control?: { type: "ephemeral" };
}

export interface ChatCompletionContentPartImage {
	type: "image_url";
	image_url: {
		url: string;
		detail?: "auto" | "low" | "high";
	};
}

export type ChatCompletionContentPart =
	| ChatCompletionContentPartText
	| ChatCompletionContentPartImage;

export interface ChatCompletionMessageToolCallParam {
	id: string;
	type: "function";
	function: {
		name: string;
		arguments: string;
	};
	extra_content?: {
		google?: {
			thought_signature?: string;
		};
	};
}

export type ChatCompletionMessageParam =
	| {
			role: "system";
			content: string | ChatCompletionContentPartText[];
			name?: string;
	  }
	| {
			role: "user";
			content: string | ChatCompletionContentPart[];
			name?: string;
	  }
	| {
			role: "assistant";
			content?: string | null;
			tool_calls?: ChatCompletionMessageToolCallParam[];
			reasoning_content?: string;
			name?: string;
	  }
	| {
			role: "tool";
			tool_call_id: string;
			content: string | ChatCompletionContentPartText[];
	  };

export interface ChatCompletionTool {
	type: "function";
	function: {
		name: string;
		description?: string;
		parameters?: Record<string, unknown>;
	};
}

export interface ChatCompletionCreateParamsStreaming {
	model: string;
	messages: ChatCompletionMessageParam[];
	stream: true;
	max_tokens?: number;
	max_completion_tokens?: number;
	tools?: ChatCompletionTool[];
	tool_choice?: string | Record<string, unknown>;
	temperature?: number;
	reasoning_effort?: string;
	stream_options?: { include_usage?: boolean };
	[key: string]: unknown;
}

export interface ChatCompletionChunkToolCallDelta {
	index: number;
	id?: string;
	type?: "function";
	function?: {
		name?: string;
		arguments?: string;
	};
	extra_content?: {
		google?: {
			thought_signature?: string;
		};
	};
}

export interface ChatCompletionChunk {
	id?: string;
	object?: string;
	created?: number;
	model?: string;
	choices?: Array<{
		index?: number;
		delta?: {
			role?: string;
			content?: string | null;
			reasoning?: string | null;
			reasoning_content?: string | null;
			tool_calls?: ChatCompletionChunkToolCallDelta[];
		};
		finish_reason?: string | null;
	}>;
	usage?: {
		prompt_tokens: number;
		completion_tokens: number;
		total_tokens?: number;
		prompt_cache_hit_tokens?: number;
		prompt_cache_miss_tokens?: number;
		prompt_tokens_details?: {
			cached_tokens?: number;
		};
	} | null;
	error?: unknown;
}

export interface OpenAICompatClientOptions {
	apiKey?: string;
	baseURL?: string;
	defaultHeaders?: Record<string, string>;
}

export interface OpenAIRequestOptions {
	signal?: AbortSignal;
}

export class OpenAICompatError extends Error {
	readonly status?: number;
	readonly headers: Record<string, string>;
	readonly code?: string;
	readonly type?: string;
	readonly error?: unknown;

	constructor(params: {
		status?: number;
		message: string;
		headers?: Record<string, string>;
		code?: string;
		type?: string;
		error?: unknown;
	}) {
		super(params.message);
		this.name = "OpenAICompatError";
		this.status = params.status;
		this.headers = params.headers ?? {};
		this.code = params.code;
		this.type = params.type;
		this.error = params.error;
	}
}

function collectLowerHeaders(headers: Headers | undefined): Record<string, string> {
	const out: Record<string, string> = {};
	if (!headers || typeof headers.forEach !== "function") return out;
	headers.forEach((value, key) => {
		out[key.toLowerCase()] = value;
	});
	return out;
}

function makeAbortError(reason?: unknown): Error {
	if (reason instanceof Error && reason.name === "AbortError") return reason;
	const err = new Error(
		reason instanceof Error
			? reason.message
			: typeof reason === "string" && reason
				? reason
				: "Request was aborted.",
	);
	err.name = "AbortError";
	return err;
}

function isAbortLike(err: unknown): boolean {
	return (
		typeof err === "object" &&
		err !== null &&
		(err as { name?: unknown }).name === "AbortError"
	);
}

function extractErrorDetails(
	payload: unknown,
): { message?: string; code?: string; type?: string; numericStatus?: number; errorObj?: unknown } {
	if (Array.isArray(payload) && payload.length > 0) {
		return extractErrorDetails(payload[0]);
	}
	if (!payload || typeof payload !== "object") return {};
	const rec = payload as Record<string, unknown>;
	const rawErr = rec.error;
	if (typeof rawErr === "string" && rawErr.trim()) {
		return { message: rawErr.trim(), errorObj: rawErr };
	}
	const errObj =
		rawErr && typeof rawErr === "object" && !Array.isArray(rawErr)
			? (rawErr as Record<string, unknown>)
			: rec;
	const rawMessage = errObj.message;
	const message =
		typeof rawMessage === "string" && rawMessage.trim()
			? rawMessage.trim()
			: rawMessage !== undefined && rawMessage !== null
				? JSON.stringify(rawMessage)
				: undefined;
	const rawCode = errObj.code ?? errObj.status;
	const numericStatus =
		typeof errObj.code === "number" && errObj.code >= 400 && errObj.code < 600
			? errObj.code
			: undefined;
	const code =
		typeof rawCode === "string" && rawCode
			? rawCode
			: typeof rawCode === "number"
				? String(rawCode)
				: undefined;
	const type = typeof errObj.type === "string" && errObj.type ? errObj.type : undefined;
	return { message, code, type, numericStatus, errorObj: rawErr ?? payload };
}

function buildApiError(
	status: number | undefined,
	rawBody: string,
	headers: Record<string, string>,
	statusText?: string,
): OpenAICompatError {
	let parsed: unknown;
	const trimmed = rawBody.trim();
	if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			/* keep rawBody as text */
		}
	}
	const details = parsed !== undefined ? extractErrorDetails(parsed) : {};
	const detailText =
		details.message ??
		(trimmed || statusText || "status code (no body)");
	const effectiveStatus = status ?? details.numericStatus;
	const message = effectiveStatus ? `${effectiveStatus} ${detailText}` : detailText;
	return new OpenAICompatError({
		status: effectiveStatus,
		message,
		headers,
		code: details.code,
		type: details.type,
		error: details.errorObj,
	});
}

function errorFromStructuredPayload(
	payload: unknown,
	headers: Record<string, string>,
	fallbackStatus?: number,
): OpenAICompatError {
	const details = extractErrorDetails(payload);
	const status = details.numericStatus ?? fallbackStatus;
	const detailText =
		details.message ??
		(details.errorObj !== undefined ? JSON.stringify(details.errorObj) : "provider error");
	const message = status ? `${status} ${detailText}` : detailText;
	return new OpenAICompatError({
		status,
		message,
		headers,
		code: details.code,
		type: details.type,
		error: details.errorObj,
	});
}

interface NonStreamingCompletion {
	id?: string;
	model?: string;
	choices?: Array<{
		index?: number;
		message?: {
			role?: string;
			content?: string | null;
			reasoning?: string | null;
			reasoning_content?: string | null;
			tool_calls?: Array<{
				id?: string;
				type?: "function";
				function?: { name?: string; arguments?: string };
				extra_content?: { google?: { thought_signature?: string } };
			}>;
		};
		finish_reason?: string | null;
	}>;
	usage?: ChatCompletionChunk["usage"];
}

function synthesizeChunkFromNonStreamingJson(
	payload: NonStreamingCompletion,
): ChatCompletionChunk {
	const first = payload.choices?.[0];
	const msg = first?.message;
	const toolCalls = msg?.tool_calls?.map((tc, index) => ({
		index,
		id: tc.id,
		type: tc.type ?? ("function" as const),
		function: tc.function,
		...(tc.extra_content ? { extra_content: tc.extra_content } : {}),
	}));
	return {
		id: payload.id,
		model: payload.model,
		choices: first
			? [
					{
						index: first.index ?? 0,
						delta: {
							role: msg?.role,
							content: msg?.content ?? undefined,
							reasoning: msg?.reasoning ?? undefined,
							reasoning_content: msg?.reasoning_content ?? undefined,
							...(toolCalls && toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
						},
						finish_reason: first.finish_reason ?? "stop",
					},
				]
			: [],
		usage: payload.usage ?? undefined,
	};
}

async function* iterateSseChunks(
	res: Response,
	controller: AbortController,
	headers: Record<string, string>,
	externalSignal?: AbortSignal,
): AsyncGenerator<ChatCompletionChunk> {
	if (!res.body) return;
	const reader = res.body.getReader();
	const timedReader = createIdleTimedReader(reader, undefined, externalSignal);
	const decoder = new TextDecoder("utf-8");
	let completed = false;
	const pendingLineParts: string[] = [];
	let dataLines: string[] = [];

	const parseEventPayload = (
		rawData: string,
	): { done: true } | { done: false; chunk?: ChatCompletionChunk } => {
		const trimmed = rawData.trim();
		if (!trimmed) return { done: false };
		if (trimmed === "[DONE]") return { done: true };
		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			throw new SyntaxError(
				"Error reading response: malformed server-sent event JSON.",
			);
		}
		if (
			parsed &&
			typeof parsed === "object" &&
			!Array.isArray(parsed) &&
			"error" in parsed &&
			(parsed as { error?: unknown }).error != null
		) {
			throw errorFromStructuredPayload(parsed, headers);
		}
		return { done: false, chunk: parsed as ChatCompletionChunk };
	};

	const processLine = (
		rawLine: string,
	): { done: true } | { done: false; chunk?: ChatCompletionChunk } => {
		const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
		if (line === "") {
			if (dataLines.length === 0) return { done: false };
			const payload = dataLines.length === 1 ? dataLines[0]! : dataLines.join("\n");
			dataLines = [];
			return parseEventPayload(payload);
		}
		if (line.startsWith(":")) return { done: false };
		if (line.startsWith("data:")) {
			dataLines.push(line.startsWith("data: ") ? line.slice(6) : line.slice(5));
		}
		return { done: false };
	};

	try {
		while (true) {
			if (externalSignal?.aborted) {
				throw makeAbortError(externalSignal.reason);
			}
			let readResult: Awaited<ReturnType<typeof reader.read>>;
			try {
				readResult = await timedReader.read();
			} catch (err) {
				if (externalSignal?.aborted || isAbortLike(err)) {
					throw makeAbortError(externalSignal?.reason ?? err);
				}
				throw err;
			}
			if (readResult.done) break;
			const decoded = decoder.decode(readResult.value, { stream: true });
			if (!decoded) continue;
			let nl = decoded.indexOf("\n");
			if (nl === -1) {
				pendingLineParts.push(decoded);
				continue;
			}
			let lineStart = 0;
			if (pendingLineParts.length > 0) {
				pendingLineParts.push(decoded.slice(0, nl));
				const firstLine = pendingLineParts.join("");
				pendingLineParts.length = 0;
				lineStart = nl + 1;
				const ev = processLine(firstLine);
				if (ev.done) {
					completed = true;
					return;
				}
				if (ev.chunk) yield ev.chunk;
				nl = decoded.indexOf("\n", lineStart);
			}
			while (nl !== -1) {
				const line = decoded.slice(lineStart, nl);
				lineStart = nl + 1;
				const ev = processLine(line);
				if (ev.done) {
					completed = true;
					return;
				}
				if (ev.chunk) yield ev.chunk;
				nl = decoded.indexOf("\n", lineStart);
			}
			if (lineStart < decoded.length) {
				pendingLineParts.push(decoded.slice(lineStart));
			}
		}

		// Flush remaining bytes from TextDecoder and any trailing unterminated line/event.
		const tailDecoded = decoder.decode();
		if (tailDecoded) pendingLineParts.push(tailDecoded);
		if (pendingLineParts.length > 0) {
			const tailBuf = pendingLineParts.join("");
			pendingLineParts.length = 0;
			const tailLines = tailBuf.split("\n");
			for (const line of tailLines) {
				const ev = processLine(line);
				if (ev.done) {
					completed = true;
					return;
				}
				if (ev.chunk) yield ev.chunk;
			}
		}
		if (dataLines.length > 0) {
			const payload = dataLines.length === 1 ? dataLines[0]! : dataLines.join("\n");
			dataLines = [];
			const ev = parseEventPayload(payload);
			if (ev.done) {
				completed = true;
				return;
			}
			if (ev.chunk) yield ev.chunk;
		}
		completed = true;
	} finally {
		timedReader.dispose();
		if (!completed) {
			controller.abort();
		}
		try {
			await reader.cancel();
		} catch {
			/* ignore cancellation failures on already-closed streams */
		}
	}
}

export class OpenAICompatClient {
	readonly baseURL: string;
	private readonly apiKey: string;
	private readonly defaultHeaders: Record<string, string>;

	readonly chat: {
		completions: {
			create: (
				body: ChatCompletionCreateParamsStreaming,
				options?: OpenAIRequestOptions,
			) => Promise<AsyncIterable<ChatCompletionChunk>>;
		};
	};

	readonly models: {
		list: (
			options?: OpenAIRequestOptions,
		) => Promise<{ data: Array<{ id: string }> }>;
	};

	constructor(options: OpenAICompatClientOptions = {}) {
		this.apiKey = options.apiKey ?? "";
		this.baseURL = (options.baseURL || "https://api.openai.com/v1").replace(
			/\/+$/,
			"",
		);
		this.defaultHeaders = { ...(options.defaultHeaders ?? {}) };

		this.chat = {
			completions: {
				create: (body, reqOptions) => this.createChatCompletion(body, reqOptions),
			},
		};
		this.models = {
			list: (reqOptions) => this.listModels(reqOptions),
		};
	}

	private buildHeaders(extra: Record<string, string>): Record<string, string> {
		const headers: Record<string, string> = {
			...this.defaultHeaders,
			...extra,
		};
		if (this.apiKey) {
			headers.Authorization = `Bearer ${this.apiKey}`;
		}
		return headers;
	}

	private async createChatCompletion(
		body: ChatCompletionCreateParamsStreaming,
		options?: OpenAIRequestOptions,
	): Promise<AsyncIterable<ChatCompletionChunk>> {
		const externalSignal = options?.signal;
		if (externalSignal?.aborted) {
			throw makeAbortError(externalSignal.reason);
		}
		const controller = new AbortController();
		const onExternalAbort = (): void => {
			controller.abort(externalSignal?.reason);
		};
		externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

		let res: Response;
		try {
			res = await globalThis.fetch(`${this.baseURL}/chat/completions`, {
				method: "POST",
				headers: this.buildHeaders({
					"Content-Type": "application/json",
					Accept: "text/event-stream",
				}),
				body: JSON.stringify(body),
				signal: controller.signal,
			});
		} catch (err) {
			externalSignal?.removeEventListener("abort", onExternalAbort);
			if (externalSignal?.aborted || isAbortLike(err)) {
				throw makeAbortError(externalSignal?.reason ?? err);
			}
			throw err;
		}

		const headers = collectLowerHeaders(res.headers);
		if (!res.ok) {
			// Keep the abort listener attached: res.text() below must remain
			// interruptible; removing it first lets a stalled error body hang the
			// read forever even after the user aborted.
			const rawBody = await res.text().catch(() => "");
			externalSignal?.removeEventListener("abort", onExternalAbort);
			if (externalSignal?.aborted) throw makeAbortError(externalSignal.reason);
			throw buildApiError(res.status, rawBody, headers, res.statusText);
		}

		const contentType = headers["content-type"] ?? "";
		if (contentType.toLowerCase().includes("application/json")) {
			// Same as the error path: the body read stays abortable.
			const rawBody = await res.text().catch(() => "");
			externalSignal?.removeEventListener("abort", onExternalAbort);
			if (externalSignal?.aborted) throw makeAbortError(externalSignal.reason);
			let parsed: unknown;
			try {
				parsed = JSON.parse(rawBody);
			} catch {
				throw buildApiError(res.status, rawBody, headers, res.statusText);
			}
			if (
				parsed &&
				typeof parsed === "object" &&
				!Array.isArray(parsed) &&
				"error" in parsed &&
				(parsed as { error?: unknown }).error != null
			) {
				throw errorFromStructuredPayload(parsed, headers);
			}
			const synthesized = synthesizeChunkFromNonStreamingJson(
				parsed as NonStreamingCompletion,
			);
			return (async function* () {
				yield synthesized;
			})();
		}

		const stream = iterateSseChunks(res, controller, headers, externalSignal);
		return {
			[Symbol.asyncIterator](): AsyncIterator<ChatCompletionChunk> {
				const inner = stream[Symbol.asyncIterator]();
				const cleanup = (): void => {
					externalSignal?.removeEventListener("abort", onExternalAbort);
				};
				return {
					async next() {
						try {
							const item = await inner.next();
							if (item.done) cleanup();
							return item;
						} catch (err) {
							cleanup();
							throw err;
						}
					},
					async return(value?: unknown) {
						cleanup();
						return inner.return
							? inner.return(value as never)
							: { done: true as const, value: undefined };
					},
					async throw(err?: unknown) {
						cleanup();
						return inner.throw
							? inner.throw(err)
							: Promise.reject(err);
					},
				};
			},
		};
	}

	private async listModels(
		options?: OpenAIRequestOptions,
	): Promise<{ data: Array<{ id: string }> }> {
		const externalSignal = options?.signal;
		if (externalSignal?.aborted) {
			throw makeAbortError(externalSignal.reason);
		}
		let res: Response;
		try {
			res = await globalThis.fetch(`${this.baseURL}/models`, {
				method: "GET",
				headers: this.buildHeaders({
					Accept: "application/json",
				}),
				signal: externalSignal,
			});
		} catch (err) {
			if (externalSignal?.aborted || isAbortLike(err)) {
				throw makeAbortError(externalSignal?.reason ?? err);
			}
			throw err;
		}
		const headers = collectLowerHeaders(res.headers);
		if (!res.ok) {
			const rawBody = await res.text().catch(() => "");
			throw buildApiError(res.status, rawBody, headers, res.statusText);
		}
		const json = (await res.json().catch(() => ({}))) as {
			data?: Array<{ id?: unknown }>;
		};
		const data = Array.isArray(json?.data)
			? json.data
					.filter((item): item is { id: string } => typeof item?.id === "string")
					.map((item) => ({ id: item.id }))
			: [];
		return { data };
	}
}
