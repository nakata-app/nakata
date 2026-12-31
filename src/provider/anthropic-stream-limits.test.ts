import { afterEach, describe, expect, test } from "bun:test";
import { runAgent } from "../agent/engine.ts";
import { AnthropicProvider } from "./anthropic.ts";
import type { CompletionEvent, CompletionRequest } from "../types/core.ts";

const originalFetch = globalThis.fetch;
const originalCap = process.env.SVELKA_MAX_TOOL_ARGUMENT_CHARS;
afterEach(() => {
	globalThis.fetch = originalFetch;
	if (originalCap === undefined) delete process.env.SVELKA_MAX_TOOL_ARGUMENT_CHARS;
	else process.env.SVELKA_MAX_TOOL_ARGUMENT_CHARS = originalCap;
});

const LEGACY_MODEL = "claude-haiku-4-5-20251001";
const sse = (...events: object[]) => events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");

async function run(effort: CompletionRequest["reasoningEffort"], maxTokens: number, stream: string) {
	let body: Record<string, unknown> = {};
	globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
		body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		return new Response(stream, { status: 200 });
	}) as typeof fetch;
	const provider = new AnthropicProvider({
		type: "anthropic", model: LEGACY_MODEL, apiKey: "test-placeholder-not-real",
		baseUrl: "https://api.anthropic.com", reasoningEffort: effort,
	});
	const request: CompletionRequest = {
		model: LEGACY_MODEL, systemPrompt: "s", messages: [{ type: "user", content: "hi" }], tools: [], maxTokens,
	};
	const events: CompletionEvent[] = [];
	for await (const event of provider.complete(request)) events.push(event);
	return { body, events };
}

describe("legacy thinking budget vs max_tokens", () => {
	test("raises max_tokens above a budget the API would reject", async () => {
		const high = await run("high", 8192, sse({ type: "message_stop" }));
		expect(high.body.thinking).toEqual({ type: "enabled", budget_tokens: 10000 });
		expect(high.body.max_tokens).toBe(11024);
		const ultracode = await run("ultracode", 8192, sse({ type: "message_stop" }));
		expect(ultracode.body.max_tokens).toBe(33024);
	});

	test("leaves max_tokens alone when it already exceeds the budget", async () => {
		const medium = await run("medium", 8192, sse({ type: "message_stop" }));
		expect(medium.body.thinking).toEqual({ type: "enabled", budget_tokens: 5000 });
		expect(medium.body.max_tokens).toBe(8192);
	});
});

describe("tool-call argument cap", () => {
	const toolStream = (...fragments: string[]) => sse(
		{ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "Write" } },
		...fragments.map((partial_json) => ({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json } })),
		{ type: "content_block_stop", index: 0 },
		{ type: "message_stop" },
	);

	test("stops a tool call whose accumulated arguments exceed the cap", async () => {
		process.env.SVELKA_MAX_TOOL_ARGUMENT_CHARS = "16";
		const { events } = await run(undefined, 8192, toolStream('{"content":"', '0123456789"}'));
		const errors = events.filter((event) => event.type === "error");
		expect(errors).toHaveLength(1);
		expect(errors[0]?.error).toBe("tool arguments exceeded 16 characters for Write");
	});

	test("lets arguments under the cap through", async () => {
		process.env.SVELKA_MAX_TOOL_ARGUMENT_CHARS = "64";
		const { events } = await run(undefined, 8192, toolStream('{"content":"', '0123456789"}'));
		expect(events.some((event) => event.type === "error")).toBe(false);
	});
});

describe("stream error retryability", () => {
	const retryableFor = async (type?: string) => {
		const { events } = await run(undefined, 8192, sse({ type: "error", error: { type, message: "boom" } }));
		const error = events.find((event) => event.type === "error");
		expect(error?.error).toBe("boom");
		return error?.retryable;
	};

	test("permanent error types are not retried", async () => {
		for (const type of ["invalid_request_error", "authentication_error", "billing_error", "permission_error", "not_found_error", "request_too_large"]) {
			expect(await retryableFor(type)).toBe(false);
		}
	});

	test("overload, rate-limit, api and unknown errors stay retryable", async () => {
		for (const type of ["overloaded_error", "rate_limit_error", "api_error", undefined]) {
			expect(await retryableFor(type)).toBe(true);
		}
	});
});

test("uncached input and cache writes both count towards non-read tokens", async () => {
	const { events } = await run(undefined, 512, sse(
		{ type: "message_start", message: { usage: {
			input_tokens: 150, cache_read_input_tokens: 800, cache_creation_input_tokens: 50,
		} } },
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Summary ready." } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
		{ type: "message_stop" },
	));
	expect(events.find(e => e.type === "done")?.usage).toMatchObject({
		input: 1000, cacheHit: 800, cacheMiss: 50, uncachedInput: 150,
	});
	let done = false;
	for await (const event of runAgent({
		provider: new AnthropicProvider({ type: "anthropic", model: LEGACY_MODEL, apiKey: "local-test" }),
		model: LEGACY_MODEL, systemPrompt: "Review", maxTokens: 512, tools: [],
		messages: [{ type: "user", content: "Summarize." }], executeTool: async () => ({ content: "" }),
	})) {
		if (event.type === "error") throw Error(event.error);
		if (event.type === "done") {
			expect(event.usage).toMatchObject({ input: 1000, output: 5, cacheHit: 800, cacheMiss: 200 });
			done = true;
		}
	}
	expect(done).toBe(true);
});

test("provider keeps the previous user boundary across 24 parallel file reads", async () => {
	const calls = Array.from({ length: 24 }, (_, i) => ({
		id: "read_" + i, name: "Read", input: { file_path: "file" + i + ".ts" },
	}));
	const messages: CompletionRequest["messages"] = [
		{ type: "user", content: "Compare these files" },
		{ type: "assistant", content: "", toolCalls: calls },
		...calls.map(call => ({
			type: "tool_result" as const, toolName: call.name, toolCallId: call.id, content: "ok",
		})),
	];
	const before = structuredClone(messages);
	const bodies: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1", port: 0,
		async fetch(req) {
			bodies.push(await req.text());
			return new Response(sse({ type: "message_stop" }), { headers: { "Content-Type": "text/event-stream" } });
		},
	});
	try {
		const provider = new AnthropicProvider({
			type: "anthropic", model: LEGACY_MODEL, apiKey: "local-test", baseUrl: server.url.origin,
		});
		for (const history of [messages.slice(0, 1), messages]) {
			await provider.completeSync({
				model: LEGACY_MODEL, systemPrompt: "Review code", messages: history, maxTokens: 100,
				tools: [{ name: "Read", description: "Read file", parametersJsonSchema: { type: "object" } }],
			});
		}
	} finally {
		server.stop(true);
	}
	expect(messages).toEqual(before);
	expect(bodies).toHaveLength(2);
	const first = JSON.parse(bodies[0]!);
	const second = JSON.parse(bodies[1]!);
	expect(second.messages[0]).toEqual(first.messages[0]);
	expect(second.messages[0].content[0].cache_control.type).toBe("ephemeral");
	expect(second.messages[2].content).toHaveLength(24);
	expect(second.messages[2].content[23].cache_control.type).toBe("ephemeral");
	expect(bodies[1]!.match(/"cache_control":/g)).toHaveLength(4);
});

describe("SSE EOF flush", () => {
	test("emits a final event whose trailing newline is missing at EOF", async () => {
		// A proxy that closes right after `message_stop` (no trailing "\n").
		const stream =
			`data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 10 } } })}\n\n` +
			`data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "HELLO" } })}\n\n` +
			`data: ${JSON.stringify({ type: "message_stop" })}`;
		const { events } = await run("medium", 8192, stream);
		expect(events.map((e) => e.type)).toEqual(["text", "done"]);
		expect(events[0]).toMatchObject({ type: "text", content: "HELLO" });
		expect(events[1]).toMatchObject({ type: "done", usage: { input: 10 } });
	});

	test("flushes a multibyte character split across the final chunk boundary", async () => {
		const bytes = new TextEncoder().encode(
			`data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ş" } })}\n\n` +
				`data: ${JSON.stringify({ type: "message_stop" })}`,
		);
		// Cut the stream right after the first byte of the two-byte "ş".
		const cut = bytes.indexOf(0xc5) + 1;
		const chunks = [bytes.slice(0, cut), bytes.slice(cut)];
		let i = 0;
		globalThis.fetch = (async () =>
			new Response(
				new ReadableStream({
					pull(controller) {
						if (i < chunks.length) controller.enqueue(chunks[i++]);
						else controller.close();
					},
				}),
				{ status: 200 },
			)) as unknown as typeof fetch;
		const provider = new AnthropicProvider({
			type: "anthropic", model: LEGACY_MODEL, apiKey: "test-placeholder-not-real",
			baseUrl: "https://api.anthropic.com", reasoningEffort: "medium",
		});
		const events: CompletionEvent[] = [];
		for await (const event of provider.complete({
			model: LEGACY_MODEL, systemPrompt: "s", messages: [{ type: "user", content: "hi" }], tools: [], maxTokens: 8192,
		})) events.push(event);
		expect(events[0]).toMatchObject({ type: "text", content: "ş" });
		expect(events.some((e) => e.type === "done")).toBe(true);
	});
});

describe("AnthropicProvider stream coalescing and O(N) drainLines", () => {
	test("coalesces rapid 1-char text and thinking deltas while flushing on kind switch, tool_call, and done", async () => {
		const deltas = [
			{ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
			...Array.from({ length: 120 }, () => ({
				type: "content_block_delta",
				index: 0,
				delta: { type: "thinking_delta", thinking: "r" },
			})),
			{ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig-1" } },
			{ type: "content_block_stop", index: 0 },
			{ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
			...Array.from({ length: 200 }, () => ({
				type: "content_block_delta",
				index: 1,
				delta: { type: "text_delta", text: "a" },
			})),
			{ type: "content_block_stop", index: 1 },
			{ type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "tc1", name: "Read" } },
			{ type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"path":"a.ts"}' } },
			{ type: "content_block_stop", index: 2 },
			{ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 42 } },
			{ type: "message_stop" },
		];
		const { events } = await run("medium", 8192, sse(...deltas));
		const thinkingText = events.filter((e) => e.type === "thinking" && e.content).map((e) => e.content).join("");
		const bodyText = events.filter((e) => e.type === "text").map((e) => e.content).join("");
		expect(thinkingText).toBe("r".repeat(120));
		expect(bodyText).toBe("a".repeat(200));
		// Coalesced far fewer than 320 raw delta events, yet first token of each kind emitted immediately.
		expect(events.filter((e) => e.type === "text").length).toBeLessThanOrEqual(2);
		expect(events.filter((e) => e.type === "thinking" && e.content).length).toBeLessThanOrEqual(2);
		// Signature seal arrives right after thinking text and before tool_call.
		const sigIdx = events.findIndex((e) => e.type === "thinking" && e.thinkingSignature === "sig-1");
		const toolIdx = events.findIndex((e) => e.type === "tool_call");
		expect(sigIdx).toBeGreaterThan(-1);
		expect(toolIdx).toBeGreaterThan(sigIdx);
		expect(events[toolIdx]?.toolCall).toMatchObject({ id: "tc1", name: "Read", input: { path: "a.ts" } });
	});

	test("flushes buffered delta after 50ms interval when stream stalls between chunks", async () => {
		const encoder = new TextEncoder();
		let ctrl!: ReadableStreamDefaultController<Uint8Array>;
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				ctrl = controller;
			},
		});
		globalThis.fetch = (async () => new Response(stream, { status: 200 })) as unknown as typeof fetch;
		const provider = new AnthropicProvider({
			type: "anthropic", model: LEGACY_MODEL, apiKey: "test-placeholder-not-real",
			baseUrl: "https://api.anthropic.com", reasoningEffort: "medium",
		});
		const iter = provider.complete({
			model: LEGACY_MODEL, systemPrompt: "s", messages: [{ type: "user", content: "hi" }], tools: [], maxTokens: 8192,
		})[Symbol.asyncIterator]();

		// First text token flushes immediately for TTFT; second stays buffered until 50ms flush timer.
		ctrl.enqueue(encoder.encode(sse(
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "first " } },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "buffered" } },
		)));
		const first = await iter.next();
		expect(first.value).toEqual({ type: "text", content: "first " });

		const second = await iter.next();
		expect(second.value).toEqual({ type: "text", content: "buffered" });

		ctrl.enqueue(encoder.encode(sse({ type: "message_stop" })));
		ctrl.close();
		const done = await iter.next();
		expect(done.value?.type).toBe("done");
	});
});
