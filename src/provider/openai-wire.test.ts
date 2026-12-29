import { afterEach, describe, expect, test } from "bun:test";
import {
	buildProviderFailureEvent,
	clearToolUnsupportedCacheForTest,
	isLocalOllamaEndpoint,
	openRouterCacheKey,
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
		expect("session_id" in body).toBe(false);
		expect("prompt_cache_key" in body).toBe(false);
	});

	test("emits stable OpenRouter prompt_cache_key across turns and shared static prefixes while preserving gateway session_id", () => {
		const orBase = "https://openrouter.ai/api/v1";
		const turn1 = prepareOpenAIWire(
			{
				model: "deepseek/deepseek-v4.1-flash-1214",
				systemPrompt: "sys",
				messages: [
					{
						type: "user",
						content: "Fix prompt cache hit rate\n\n[dynamic task context]\n# Current date\n2026-12-26",
					},
				],
				tools: [],
				maxTokens: 1024,
				cacheSessionId: "sess-1",
			},
			{ providerType: "openrouter", baseURL: orBase },
		).buildBody(undefined);

		const turn2Compacted = prepareOpenAIWire(
			{
				model: "deepseek/deepseek-v4.1-flash-1214",
				systemPrompt: "sys",
				messages: [
					{ type: "system", content: "[Context budget: older assistant/tool history omitted]" },
					{ type: "user", content: "Fix prompt cache hit rate" },
					{ type: "assistant", content: "working on it" },
				],
				tools: [],
				maxTokens: 1024,
				cacheSessionId: "sess-1",
			},
			{ providerType: "openrouter", baseURL: orBase },
		).buildBody(undefined);

		const otherSession = prepareOpenAIWire(
			{
				model: "deepseek/deepseek-v4.1-flash-1214",
				systemPrompt: "sys",
				messages: [{ type: "user", content: "Different task altogether" }],
				tools: [],
				maxTokens: 1024,
				cacheSessionId: "sess-2",
			},
			{ providerType: "openrouter", baseURL: orBase },
		).buildBody(undefined);

		expect(typeof turn1.prompt_cache_key).toBe("string");
		expect("session_id" in turn1).toBe(false);
		expect(turn2Compacted.prompt_cache_key).toBe(turn1.prompt_cache_key);
		expect(otherSession.prompt_cache_key).toBe(turn1.prompt_cache_key);

		// Different system prompts still receive distinct OpenRouter prefix keys, and
		// empty-system calls fall back to session_id + prompt_cache_key.
		const otherSys = prepareOpenAIWire(
			{
				model: "deepseek/deepseek-v4.1-flash-1214",
				systemPrompt: "other-sys",
				messages: [{ type: "user", content: "hi" }],
				tools: [],
				maxTokens: 1024,
			},
			{ providerType: "openrouter", baseURL: orBase },
		).buildBody(undefined);
		expect(otherSys.prompt_cache_key).not.toBe(turn1.prompt_cache_key);

		const noSys = prepareOpenAIWire(
			{
				model: "deepseek/deepseek-v4.1-flash-1214",
				systemPrompt: "",
				messages: [{ type: "user", content: "hi" }],
				tools: [],
				maxTokens: 1024,
				cacheSessionId: "sess-nosys",
			},
			{ providerType: "openrouter", baseURL: orBase },
		).buildBody(undefined);
		expect(noSys.session_id).toBe(noSys.prompt_cache_key);

		// Non-OpenRouter endpoints and empty histories never receive OpenRouter routing fields.
		expect(openRouterCacheKey("http://127.0.0.1:11434/v1", "deepseek-v4.1-flash", [{ type: "user", content: "hi" }])).toBeUndefined();
		expect(openRouterCacheKey(orBase, "deepseek/deepseek-v4.1-flash-1214", [])).toBeUndefined();

		// Nakata Go gateway (/cli-v1) also emits sticky session_id + prompt_cache_key for OpenRouter KV caching.
		const goKey = openRouterCacheKey("https://nakata.app/cli-v1", "deepseek-v4.1-flash", [{ type: "user", content: "Refactor auth" }], "sess-go-1");
		const goKeySame = openRouterCacheKey("https://nakata.app/cli-v1", "deepseek-v4.1-flash", [{ type: "user", content: "Refactor auth" }], "sess-go-1");
		const goKeyOther = openRouterCacheKey("https://nakata.app/cli-v1", "deepseek-v4.1-flash", [{ type: "user", content: "Refactor auth" }], "sess-go-2");
		expect(typeof goKey).toBe("string");
		expect(goKey).toBe(goKeySame);
		expect(goKey).not.toBe(goKeyOther);

		// Explicit cacheSessionId prevents collisions even when sessions start identically or with empty content.
		const sessA = openRouterCacheKey(orBase, "deepseek/deepseek-v4.1-flash-1214", [{ type: "user", content: "ee" }], "sess-aaa");
		const sessB = openRouterCacheKey(orBase, "deepseek/deepseek-v4.1-flash-1214", [{ type: "user", content: "ee" }], "sess-bbb");
		const sessAEmpty = openRouterCacheKey(orBase, "deepseek/deepseek-v4.1-flash-1214", [], "sess-aaa");
		expect(typeof sessA).toBe("string");
		expect(sessA).not.toBe(sessB);
		expect(sessAEmpty).toBe(sessA);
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

	test("enables cache_control on OpenRouter Claude system prompt while keeping GLM plain", () => {
		const claudeWire = prepareOpenAIWire(
			{
				model: "anthropic/claude-haiku-5.5",
				systemPrompt: "sys prompt",
				messages: [{ type: "user", content: "hi" }],
				tools: [],
				maxTokens: 256,
			},
			{ providerType: "openrouter", baseURL: "https://openrouter.ai/api/v1" },
		);
		const claudeSys = claudeWire.buildBody(undefined).messages[0] as {
			role: string;
			content: unknown;
		};
		expect(claudeSys).toEqual({
			role: "system",
			content: [{ type: "text", text: "sys prompt", cache_control: { type: "ephemeral" } }],
		});

		const glmWire = prepareOpenAIWire(
			{
				model: "z-ai/glm-5.3",
				systemPrompt: "sys prompt",
				messages: [{ type: "user", content: "hi" }],
				tools: [],
				maxTokens: 256,
			},
			{ providerType: "openrouter", baseURL: "https://openrouter.ai/api/v1" },
		);
		expect(glmWire.buildBody(undefined).messages[0]).toEqual({
			role: "system",
			content: "sys prompt",
		});
	});

	test("skips DeepSeek reasoning_content round-trip on OpenRouter & Go gateway while preserving direct DeepSeek", () => {
		const history: CompletionRequest["messages"] = [
			{ type: "user", content: "hi" },
			{ type: "assistant", content: "done", thinking: "huge reasoning block" },
			{ type: "user", content: "next" },
		];
		const orWire = prepareOpenAIWire(
			{
				model: "deepseek/deepseek-v4.1-flash-1214",
				systemPrompt: "sys",
				messages: history,
				tools: [],
				maxTokens: 256,
			},
			{ providerType: "openrouter", baseURL: "https://openrouter.ai/api/v1" },
		).buildBody(undefined);
		const orAsst = orWire.messages[2] as { reasoning_content?: string };
		expect(orAsst.reasoning_content).toBeUndefined();

		const gwWire = prepareOpenAIWire(
			{
				model: "deepseek-v4.1-flash",
				systemPrompt: "sys",
				messages: history,
				tools: [],
				maxTokens: 256,
			},
			{ providerType: "custom", baseURL: "https://nakata.app/cli-v1" },
		).buildBody(undefined);
		const gwAsst = gwWire.messages[2] as { reasoning_content?: string };
		expect(gwAsst.reasoning_content).toBeUndefined();

		const directWire = prepareOpenAIWire(
			{
				model: "deepseek-reasoner",
				systemPrompt: "sys",
				messages: history,
				tools: [],
				maxTokens: 256,
			},
			{ providerType: "deepseek", baseURL: "https://api.deepseek.com/v1" },
		).buildBody(undefined);
		const directAsst = directWire.messages[2] as { reasoning_content?: string };
		expect(directAsst.reasoning_content).toBe("huge reasoning block");
	});

	test("caps OpenRouter DeepSeek low effort via reasoning.max_tokens instead of open-ended reasoning_effort", () => {
		const orWire = prepareOpenAIWire(
			{
				model: "deepseek/deepseek-v4.1-flash-1214",
				systemPrompt: "sys",
				messages: [{ type: "user", content: "hi" }],
				tools: [],
				maxTokens: 256,
				reasoningEffort: "low",
			},
			{ providerType: "openrouter", baseURL: "https://openrouter.ai/api/v1" },
		).buildBody(undefined);
		expect(orWire.reasoning_effort).toBeUndefined();
		expect(orWire.reasoning).toEqual({ max_tokens: 512 });

		const orHighWire = prepareOpenAIWire(
			{
				model: "deepseek/deepseek-v4.1-flash-1214",
				systemPrompt: "sys",
				messages: [{ type: "user", content: "hi" }],
				tools: [],
				maxTokens: 256,
				reasoningEffort: "high",
			},
			{ providerType: "openrouter", baseURL: "https://openrouter.ai/api/v1" },
		).buildBody(undefined);
		expect(orHighWire.reasoning_effort).toBe("high");
		expect(orHighWire.reasoning).toBeUndefined();
	});
});
