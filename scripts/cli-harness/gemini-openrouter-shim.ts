// Gemini-API -> OpenRouter chat-completions bridge for clean CLI benchmarks.
//
// Gemini CLI only speaks the Google generateContent protocol. To compare it
// against other CLIs on the exact same OpenRouter model, we point its
// GOOGLE_VERTEX_BASE_URL here and translate requests/responses (text, tool
// declarations, tool calls, usage). It is benchmark plumbing, not a product
// compatibility layer: no Gemini-specific features beyond chat + tools.

type Json = Record<string, unknown>;

export type GeminiPart = {
	text?: string;
	thought?: boolean;
	functionCall?: { name?: string; args?: Json };
	functionResponse?: { name?: string; response?: Json };
};

export type GeminiContent = { role?: string; parts?: GeminiPart[] };

export type GeminiRequest = {
	contents?: GeminiContent[];
	systemInstruction?: { parts?: GeminiPart[] } | string;
	tools?: Array<{ functionDeclarations?: Array<Record<string, unknown>> }>;
	generationConfig?: {
		temperature?: number;
		topP?: number;
		maxOutputTokens?: number;
		stopSequences?: string[];
	};
};

type OpenAIMessage =
	| { role: "system" | "user"; content: string }
	| {
			role: "assistant";
			content: string | null;
			tool_calls?: Array<{
				id: string;
				type: "function";
				function: { name: string; arguments: string };
			}>;
	  }
	| { role: "tool"; tool_call_id: string; content: string };

type OpenAITool = {
	type: "function";
	function: { name: string; description?: string; parameters?: Json };
};

function lowerTypes(schema: unknown): unknown {
	if (Array.isArray(schema)) return schema.map(lowerTypes);
	if (!schema || typeof schema !== "object") return schema;
	const out: Json = {};
	for (const [key, value] of Object.entries(schema as Json)) {
		// Gemini-only ordering/noise that OpenAI-compatible providers reject or ignore.
		if (key === "propertyOrdering" || key === "default") continue;
		if (key === "type" && typeof value === "string") {
			out[key] = value.toLowerCase();
		} else if (key === "properties" && value && typeof value === "object") {
			const props: Json = {};
			for (const [prop, spec] of Object.entries(value as Json)) {
				props[prop] = lowerTypes(spec);
			}
			out[key] = props;
		} else {
			out[key] = lowerTypes(value);
		}
	}
	return out;
}

function systemText(req: GeminiRequest): string {
	const sys = req.systemInstruction;
	if (!sys) return "";
	if (typeof sys === "string") return sys;
	return (sys.parts ?? [])
		.map((p) => (typeof p.text === "string" ? p.text : ""))
		.filter(Boolean)
		.join("\n");
}

/**
 * Convert a Gemini generateContent request into OpenRouter chat messages.
 * Function-response parts are matched to the most recent pending call with the
 * same tool name (Gemini doesn't carry OpenAI-style call ids).
 */
export function geminiToOpenAI(req: GeminiRequest): {
	messages: OpenAIMessage[];
	tools: OpenAITool[];
} {
	const messages: OpenAIMessage[] = [];
	const sys = systemText(req);
	if (sys) messages.push({ role: "system", content: sys });

	const pendingByName = new Map<string, string[]>();
	let callSeq = 0;

	for (const content of req.contents ?? []) {
		const role = content.role === "model" ? "assistant" : "user";
		const parts = content.parts ?? [];
		if (role === "assistant") {
			const text = parts
				.map((p) => (typeof p.text === "string" && !p.thought ? p.text : ""))
				.filter(Boolean)
				.join("");
			const calls = parts.filter(
				(p): p is GeminiPart & { functionCall: { name?: string; args?: Json } } =>
					Boolean(p.functionCall),
			);
			if (calls.length > 0) {
				const toolCalls = calls.map((p) => {
					const name = p.functionCall.name ?? "tool";
					const id = `call_${++callSeq}`;
					const queue = pendingByName.get(name) ?? [];
					queue.push(id);
					pendingByName.set(name, queue);
					return {
						id,
						type: "function" as const,
						function: {
							name,
							arguments: JSON.stringify(p.functionCall.args ?? {}),
						},
					};
				});
				messages.push({
					role: "assistant",
					content: text || null,
					tool_calls: toolCalls,
				});
			} else if (text) {
				messages.push({ role: "assistant", content: text });
			}
			continue;
		}

		// User turn: may interleave normal text with tool results.
		for (const part of parts) {
			if (part.functionResponse) {
				const name = part.functionResponse.name ?? "tool";
				const queue = pendingByName.get(name) ?? [];
				const id = queue.shift() ?? `call_unknown_${++callSeq}`;
				messages.push({
					role: "tool",
					tool_call_id: id,
					content: JSON.stringify(part.functionResponse.response ?? {}),
				});
			} else if (typeof part.text === "string" && part.text) {
				messages.push({ role: "user", content: part.text });
			}
		}
	}

	const tools: OpenAITool[] = [];
	for (const group of req.tools ?? []) {
		for (const decl of group.functionDeclarations ?? []) {
			const name = typeof decl.name === "string" ? decl.name : "";
			if (!name) continue;
			tools.push({
				type: "function",
				function: {
					name,
					...(typeof decl.description === "string"
						? { description: decl.description }
						: {}),
					...(decl.parameters
						? { parameters: lowerTypes(decl.parameters) as Json }
						: decl.parametersJsonSchema
							? { parameters: lowerTypes(decl.parametersJsonSchema) as Json }
							: {}),
				},
			});
		}
	}
	return { messages, tools };
}

export function openAIBody(
	req: GeminiRequest,
	model: string,
	stream: boolean,
): Json {
	const { messages, tools } = geminiToOpenAI(req);
	const g = req.generationConfig ?? {};
	const body: Json = { model, messages, stream };
	if (tools.length > 0) {
		body.tools = tools;
		body.tool_choice = "auto";
	}
	if (typeof g.temperature === "number") body.temperature = g.temperature;
	if (typeof g.topP === "number") body.top_p = g.topP;
	if (typeof g.maxOutputTokens === "number")
		body.max_tokens = g.maxOutputTokens;
	if (Array.isArray(g.stopSequences) && g.stopSequences.length > 0)
		body.stop = g.stopSequences;
	if (stream) body.stream_options = { include_usage: true };
	body.usage = { include: true };
	return body;
}

type OpenAIToolCallDelta = {
	index?: number;
	id?: string;
	function?: { name?: string; arguments?: string };
};

type OpenAIDelta = {
	role?: string;
	content?: string | null;
	tool_calls?: OpenAIToolCallDelta[];
};

type OpenAIChoice = {
	message?: { content?: string | null; tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }> };
	delta?: OpenAIDelta;
	finish_reason?: string | null;
};

export type OpenAIResponse = {
	choices?: OpenAIChoice[];
	usage?: {
		prompt_tokens?: number;
		completion_tokens?: number;
		total_tokens?: number;
		cost?: number;
	};
};

function finishReason(reason: string | null | undefined): string {
	if (reason === "length") return "MAX_TOKENS";
	if (reason === "content_filter") return "SAFETY";
	return "STOP";
}

function usageMeta(usage: OpenAIResponse["usage"]): Json | undefined {
	if (!usage) return undefined;
	const prompt = usage.prompt_tokens ?? 0;
	const completion = usage.completion_tokens ?? 0;
	return {
		promptTokenCount: prompt,
		candidatesTokenCount: completion,
		totalTokenCount: usage.total_tokens ?? prompt + completion,
	};
}

/** Gemini-part shape from a settled OpenAI assistant message. */
export function openAIMessageToGeminiParts(
	content: string | null | undefined,
	toolCalls:
		| Array<{ id?: string; function?: { name?: string; arguments?: string } }>
		| undefined,
): GeminiPart[] {
	const parts: GeminiPart[] = [];
	if (content) parts.push({ text: content });
	for (const call of toolCalls ?? []) {
		let args: Json = {};
		try {
			const parsed = JSON.parse(call.function?.arguments ?? "{}");
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				args = parsed as Json;
			}
		} catch {
			args = {};
		}
		parts.push({ functionCall: { name: call.function?.name ?? "tool", args } });
	}
	if (parts.length === 0) parts.push({ text: "" });
	return parts;
}

function geminiResponse(
	parts: GeminiPart[],
	finish: string | null | undefined,
	usage: OpenAIResponse["usage"],
): Json {
	return {
		candidates: [
			{
				content: { parts, role: "model" },
				finishReason: finishReason(finish),
				index: 0,
			},
		],
		...(usage ? { usageMetadata: usageMeta(usage) } : {}),
	};
}

export function openAIToGemini(body: OpenAIResponse): Json {
	const choice = body.choices?.[0];
	return geminiResponse(
		openAIMessageToGeminiParts(
			choice?.message?.content,
			choice?.message?.tool_calls,
		),
		choice?.finish_reason,
		body.usage,
	);
}

type ToolAcc = { name: string; arguments: string };

async function pipeStream(
	upstream: Response,
	write: (part: GeminiPart[], finish?: string, usage?: OpenAIResponse["usage"]) => void,
): Promise<void> {
	const reader = upstream.body?.getReader();
	if (!reader) throw new Error("upstream response has no body");
	const decoder = new TextDecoder();
	let buffer = "";
	let finish: string | null = null;
	let usage: OpenAIResponse["usage"] | undefined;
	const toolAcc = new Map<number, ToolAcc>();

	const handleChunk = (payload: OpenAIResponse) => {
		const choice = payload.choices?.[0];
		if (payload.usage) usage = payload.usage;
		if (choice?.finish_reason) finish = choice.finish_reason;
		const delta = choice?.delta;
		if (!delta) return;
		const text = delta.content;
		if (typeof text === "string" && text.length > 0) write([{ text }]);
		for (const tc of delta.tool_calls ?? []) {
			const index = tc.index ?? 0;
			const current = toolAcc.get(index) ?? { name: "", arguments: "" };
			if (tc.function?.name) current.name = tc.function.name;
			if (tc.function?.arguments) current.arguments += tc.function.arguments;
			toolAcc.set(index, current);
		}
	};

	const drain = (flush: boolean) => {
		let split = buffer.indexOf("\n\n");
		while (split >= 0) {
			const block = buffer.slice(0, split);
			buffer = buffer.slice(split + 2);
			for (const line of block.split("\n")) {
				const trimmed = line.trim();
				if (!trimmed.startsWith("data:")) continue;
				const data = trimmed.slice(5).trim();
				if (!data || data === "[DONE]") continue;
				try {
					handleChunk(JSON.parse(data) as OpenAIResponse);
				} catch {
					/* ignore malformed keepalive lines */
				}
			}
			split = buffer.indexOf("\n\n");
		}
		if (flush && buffer.trim()) {
			const data = buffer.trim().replace(/^data:/, "").trim();
			if (data && data !== "[DONE]") {
				try {
					handleChunk(JSON.parse(data) as OpenAIResponse);
				} catch {}
			}
			buffer = "";
		}
	};

	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		buffer += decoder.decode(value, { stream: true });
		drain(false);
	}
	drain(true);

	const ordered = [...toolAcc.entries()].sort((a, b) => a[0] - b[0]);
	if (ordered.length > 0) {
		const parts: GeminiPart[] = ordered.map(([, acc]) => {
			let args: Json = {};
			try {
				const parsed = JSON.parse(acc.arguments || "{}");
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
					args = parsed as Json;
				}
			} catch {
				args = {};
			}
			return { functionCall: { name: acc.name || "tool", args } };
		});
		write(parts, finish ?? "tool_calls", usage);
	} else {
		write([], finish ?? "stop", usage);
	}
}

function requestModel(req: GeminiRequest, path: string, fallback: string): string {
	const fromPath = path.match(/publishers\/([^/]+)\/models\/([^:/?]+)/);
	if (fromPath) return `${fromPath[1]}/${fromPath[2]}`;
	const simple = path.match(/\/models\/([^:/?]+)/);
	if (simple) return simple[1];
	const gc = req as { model?: unknown };
	return typeof gc.model === "string" ? gc.model : fallback;
}

export interface ShimOptions {
	apiKey: string;
	/** OpenRouter-compatible base URL (no trailing slash). */
	baseUrl?: string;
	/** Model used when the request path doesn't name a publisher/model pair. */
	defaultModel?: string;
	port?: number;
	/** Optional request log sink (tests). */
	onRequest?: (info: { path: string; model: string }) => void;
	/** Override fetch for tests. */
	fetchImpl?: typeof fetch;
}

export function createGeminiShimHandler(options: ShimOptions) {
	const baseUrl = (options.baseUrl ?? "https://openrouter.ai/api/v1").replace(/\/$/, "");
	const defaultModel = options.defaultModel ?? "deepseek/deepseek-v4.1-flash-1214";
	const doFetch = options.fetchImpl ?? fetch;

	return async (request: Request): Promise<Response> => {
		const url = new URL(request.url);
		if (request.method !== "POST") {
			return Response.json({ error: "method not allowed" }, { status: 405 });
		}
		if (url.pathname.endsWith(":countTokens")) {
			const body = (await request.json().catch(() => ({}))) as GeminiRequest;
			const text = JSON.stringify(body);
			return Response.json({ totalTokens: Math.max(1, Math.ceil(text.length / 4)) });
		}
		const stream = url.pathname.includes(":streamGenerateContent");
		const body = (await request.json().catch(() => ({}))) as GeminiRequest;
		const model = requestModel(body, url.pathname, defaultModel);
		options.onRequest?.({ path: url.pathname, model });

		const upstream = await doFetch(`${baseUrl}/chat/completions`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${options.apiKey}`,
				"content-type": "application/json",
				...(stream ? { accept: "text/event-stream" } : {}),
			},
			body: JSON.stringify(openAIBody(body, model, stream)),
		});

		if (!upstream.ok) {
			const text = await upstream.text().catch(() => "");
			return Response.json(
				{
					error: {
						code: upstream.status,
						message: text.slice(0, 4000),
						status: upstream.statusText,
					},
				},
				{ status: upstream.status },
			);
		}

		if (!stream) {
			const json = (await upstream.json()) as OpenAIResponse;
			return Response.json(openAIToGemini(json));
		}

		const encoder = new TextEncoder();
		let closed = false;
		const sse = new ReadableStream<Uint8Array>({
			async start(controller) {
				const enqueue = (text: string) => {
					if (closed) return;
					try {
						controller.enqueue(encoder.encode(text));
					} catch {
						closed = true;
					}
				};
				const send = (parts: GeminiPart[], finish?: string, usage?: OpenAIResponse["usage"]) => {
					const chunk = geminiResponse(parts, finish, usage);
					enqueue(`data: ${JSON.stringify(chunk)}\r\n\r\n`);
				};
				try {
					await pipeStream(upstream, send);
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					enqueue(`data: ${JSON.stringify({ error: { code: 502, message } })}\r\n\r\n`);
				} finally {
					if (!closed) {
						try {
							controller.close();
						} catch {}
					}
				}
			},
			cancel() {
				closed = true;
			},
		});
		return new Response(sse, {
			headers: {
				"content-type": "text/event-stream",
				"cache-control": "no-cache",
			},
		});
	};
}

export function startGeminiShim(options: ShimOptions & { port?: number }) {
	const handler = createGeminiShimHandler(options);
	const port = options.port ?? 0;
	const server = Bun.serve({ hostname: "127.0.0.1", port, fetch: handler });
	return {
		url: `http://127.0.0.1:${server.port}`,
		port: server.port,
		stop: () => server.stop(true),
	};
}

if (import.meta.main) {
	const apiKey = process.env.OPENROUTER_API_KEY;
	if (!apiKey) {
		console.error("OPENROUTER_API_KEY is required");
		process.exit(2);
	}
	const port = Number(process.argv[2] ?? process.env.GEMINI_SHIM_PORT ?? 18777);
	const model = process.env.GEMINI_SHIM_MODEL ?? "deepseek/deepseek-v4.1-flash-1214";
	const shim = startGeminiShim({
		apiKey,
		port,
		defaultModel: model,
		onRequest: (info) => console.error(`[gemini-shim] ${info.path} -> ${info.model}`),
	});
	console.log(`listening ${shim.url}`);
}
