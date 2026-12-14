import { afterEach, describe, expect, test } from "bun:test";
import {
	buildProviderFailureEvent,
	clearToolUnsupportedCacheForTest,
	isLocalOllamaEndpoint,
	parseRetryAfterMs,
	prepareOpenAIWire,
	retryFieldsFromError,
	safeEndpointIdentity,
	sanitizeMessagesForToolless,
	stripInjectedUserContextForLocal,
} from "./openai-wire.ts";
import { OpenAIProvider } from "./openai.ts";
import type { CompletionEvent, CompletionRequest } from "../types/core.ts";

const originalFetch = globalThis.fetch;
afterEach(() => {
	(globalThis as unknown as { fetch: typeof fetch }).fetch = originalFetch;
	clearToolUnsupportedCacheForTest();
});

describe("openai-wire retry and failure normalization", () => {
	test("parses numeric, HTTP-date, and invalid retry-after headers without NaN", () => {
		expect(parseRetryAfterMs("3")).toBe(3000);
		expect(parseRetryAfterMs("0")).toBe(0);
		expect(parseRetryAfterMs("not-a-date-or-number")).toBeUndefined();
		const futureDate = new Date(Date.now() + 5000).toUTCString();
		const parsedDateMs = parseRetryAfterMs(futureDate);
		expect(parsedDateMs).toBeGreaterThanOrEqual(0);
		expect(Number.isFinite(parsedDateMs)).toBe(true);
	});

	test("reads case-insensitive headers and Web Headers while marking AbortError non-retryable", () => {
		const abortErr = Object.assign(new Error("aborted"), { name: "AbortError", status: 500 });
		expect(retryFieldsFromError(abortErr).retryable).toBe(false);

		const headers = new Headers({ "Retry-After": "4" });
		const rateLimit = retryFieldsFromError({ status: 429, headers });
		expect(rateLimit).toEqual({ status: 429, retryable: true, retryAfterMs: 4000 });
	});

	test("sanitizes URL query/hash and unsafe error codes in buildProviderFailureEvent", () => {
		expect(safeEndpointIdentity("https://api.example.com/v1/?api_key=secret#frag")).toBe(
			"https://api.example.com/v1",
		);
		const ev = buildProviderFailureEvent(
			Object.assign(new Error("boom"), { status: 503, code: "bad code with spaces!", type: "server_error" }),
			"openai",
			"https://api.example.com/v1/?token=secret",
			"gpt-4o",
		);
		expect(ev.providerFailure?.endpoint).toBe("https://api.example.com/v1");
		expect(ev.providerFailure?.code).toBeUndefined();
		expect(ev.providerFailure?.errorType).toBe("server_error");
		expect(ev.retryable).toBe(true);
	});
});

describe("openai-wire local Ollama and DeepSeek preparation", () => {
	test("strips injected user context and collapses tools on local Ollama daemon", () => {
		expect(isLocalOllamaEndpoint("http://127.0.0.1:11434/v1")).toBe(true);
		expect(isLocalOllamaEndpoint("https://api.openai.com/v1")).toBe(false);

		const req: CompletionRequest = {
			model: "ollama/qwen3:8b",
			systemPrompt: "X".repeat(2000),
			messages: [
				{ type: "user", content: "hello\n\n[dynamic task context]\nextra" },
				{ type: "assistant", content: "calling", toolCalls: [{ id: "1", name: "Bash", input: { command: "ls" } }] },
				{ type: "tool_result", toolCallId: "1", toolName: "Bash", content: "ok" },
			],
			tools: [{ name: "Bash", description: "run", parametersJsonSchema: { type: "object" } }],
			maxTokens: 512,
		};
		const wire = prepareOpenAIWire(req, {
			providerType: "openai",
			baseURL: "http://127.0.0.1:11434/v1",
		});
		expect(wire.localDaemon).toBe(true);
		expect(wire.activeTools).toBeUndefined();
		const body = wire.buildBody(wire.activeTools);
		expect(body.tools).toBeUndefined();
		expect(body.messages[0]).toMatchObject({ role: "system" });
		expect(body.messages[1]).toEqual({ role: "user", content: "hello" });
		expect(sanitizeMessagesForToolless(stripInjectedUserContextForLocal(req.messages))).toHaveLength(3);
	});

	test("forces tool_choice=auto for non-auto DeepSeek requests", () => {
		const wire = prepareOpenAIWire(
			{
				model: "deepseek-v4.1-flash",
				systemPrompt: "You help.",
				messages: [{ type: "user", content: "hi" }],
				tools: [{ name: "Bash", description: "run", parametersJsonSchema: { type: "object" } }],
				toolChoice: "required",
				maxTokens: 512,
			},
			{ providerType: "deepseek", baseURL: "https://api.deepseek.com/v1" },
		);
		expect(wire.wireModel).toBe("deepseek-flash");
		const body = wire.buildBody(wire.activeTools);
		expect(body.tool_choice).toBe("auto");
	});
});

describe("OpenAIProvider stream error cleanup", () => {
	test("invokes iterator return/cancels stream cleanly on early consumer break", async () => {
		const sse = [
			'data: {"id":"1","choices":[{"index":0,"delta":{"content":"first "}}]}\n\n',
			'data: {"id":"1","choices":[{"index":0,"delta":{"content":"second"}}]}\n\n',
			"data: [DONE]\n\n",
		].join("");
		let readerCancelled = false;
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(sse));
				// Intentionally leave stream open so consumer break triggers cancel().
			},
			cancel() {
				readerCancelled = true;
			},
		});
		(globalThis as unknown as { fetch: typeof fetch }).fetch = (async () =>
			new Response(stream, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			})) as unknown as typeof fetch;

		const provider = new OpenAIProvider({
			type: "openai",
			apiKey: "test-key",
			baseUrl: "https://mock.local/v1",
			model: "gpt-4o",
		});
		const seen: CompletionEvent[] = [];
		for await (const ev of provider.complete({
			model: "gpt-4o",
			systemPrompt: "sys",
			messages: [{ type: "user", content: "hi" }],
			tools: [],
			maxTokens: 256,
		})) {
			seen.push(ev);
			break;
		}
		expect(seen).toEqual([{ type: "text", content: "first " }]);
		expect(readerCancelled).toBe(true);
	});
});
