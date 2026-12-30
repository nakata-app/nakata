import { afterEach, describe, expect, test } from "bun:test";
import { createServer } from "node:http";
import { OpenAICompatClient, OpenAICompatError } from "./openai-http.ts";
import { OpenAIProvider } from "./openai.ts";
import { createIdleTimedReader } from "./stream-idle-timeout.ts";
import type { CompletionEvent } from "../types/core.ts";

let activeServer: ReturnType<typeof Bun.serve> | null = null;

afterEach(() => {
	if (activeServer) {
		activeServer.stop(true);
		activeServer = null;
	}
});

function startServer(
	handler: (req: Request) => Response | Promise<Response>,
): string {
	activeServer = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: handler,
	});
	return `http://127.0.0.1:${activeServer.port}/v1`;
}

describe("OpenAICompatClient (hand-rolled HTTP + SSE)", () => {
	test("streams SSE chunks split mid-line, across CRLF, multi-byte UTF-8, comments, tool_calls, and usage", async () => {
		let seenAuth = "";
		let seenCustom = "";
		let seenPath = "";
		const baseURL = startServer(async (req) => {
			seenAuth = req.headers.get("authorization") ?? "";
			seenCustom = req.headers.get("x-test-header") ?? "";
			seenPath = new URL(req.url).pathname;

			const encoder = new TextEncoder();
			// Intentionally split a multi-byte UTF-8 Turkish character ("ğ") and JSON lines across chunks
			const fullPayload = [
				": OPENROUTER PROCESSING\r\n\r\n",
				'data: {"choices":[{"delta":{"reasoning_content":"düşün"}}]}\r\n\r\n',
				'data: {"choices":[{"delta":{"content":"Merha"}}]}\n\n',
				'data: {"choices":[{"delta":{"content":"ba ğüşöçı"}}]}\n\n',
				'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"Read","arguments":"{\\"file_path\\":\\"a.ts\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
				'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":7,"prompt_tokens_details":{"cached_tokens":8}}}\n\n',
				"data: [DONE]\n\n",
			].join("");
			const rawBytes = encoder.encode(fullPayload);
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					// Emit tiny 7-byte slices to force mid-UTF-8 and mid-line chunk boundaries.
					for (let i = 0; i < rawBytes.length; i += 7) {
						controller.enqueue(rawBytes.slice(i, i + 7));
					}
					controller.close();
				},
			});
			return new Response(stream, {
				status: 200,
				headers: { "content-type": "text/event-stream; charset=utf-8" },
			});
		});

		const client = new OpenAICompatClient({
			apiKey: "sk-unit-test",
			baseURL: `${baseURL}/`,
			defaultHeaders: { "X-Test-Header": "nakata-wave7" },
		});
		expect(client.baseURL).toBe(baseURL);

		const provider = new OpenAIProvider({
			type: "openai",
			apiKey: "sk-unit-test",
			baseUrl: baseURL,
			model: "gpt-4o",
		});
		(provider as unknown as { client: OpenAICompatClient }).client = client;

		const events: CompletionEvent[] = [];
		for await (const ev of provider.complete({
			model: "gpt-4o",
			systemPrompt: "sys",
			messages: [{ type: "user", content: "hi" }],
			tools: [],
			maxTokens: 64,
		})) {
			events.push(ev);
		}

		expect(seenPath).toBe("/v1/chat/completions");
		expect(seenAuth).toBe("Bearer sk-unit-test");
		expect(seenCustom).toBe("nakata-wave7");
		expect(events.filter((e) => e.type === "thinking").map((e) => e.content).join("")).toBe("düşün");
		expect(events.filter((e) => e.type === "text").map((e) => e.content).join("")).toBe("Merhaba ğüşöçı");
		const tc = events.find((e) => e.type === "tool_call");
		expect(tc?.toolCall?.id).toBe("call_1");
		expect(tc?.toolCall?.name).toBe("Read");
		expect(tc?.toolCall?.input).toEqual({ file_path: "a.ts" });
		const done = events.find((e) => e.type === "done");
		expect(done?.usage).toEqual({ input: 12, output: 7, cacheHit: 8, cacheMiss: 4 });
	});

	test("surfaces HTTP 429 with lowercase retry-after header, code, and type into retryable provider error", async () => {
		const baseURL = startServer(() =>
			new Response(
				JSON.stringify({
					error: {
						message: "Rate limit exceeded",
						type: "rate_limit_error",
						code: "rate_limit_exceeded",
					},
				}),
				{
					status: 429,
					headers: {
						"Content-Type": "application/json",
						"Retry-After": "3",
					},
				},
			),
		);

		const provider = new OpenAIProvider({
			type: "openai",
			apiKey: "sk-test",
			baseUrl: baseURL,
			model: "gpt-4o",
		});
		const events: CompletionEvent[] = [];
		for await (const ev of provider.complete({
			model: "gpt-4o",
			systemPrompt: "",
			messages: [{ type: "user", content: "hi" }],
			tools: [],
			maxTokens: 32,
		})) {
			events.push(ev);
		}
		const err = events.find((e) => e.type === "error");
		expect(err).toBeDefined();
		expect(err?.status).toBe(429);
		expect(err?.retryable).toBe(true);
		expect(err?.retryAfterMs).toBe(3000);
		expect(err?.error).toContain("429");
		expect(err?.error).toContain("Rate limit exceeded");
		expect(err?.providerFailure?.code).toBe("rate_limit_exceeded");
		expect(err?.providerFailure?.errorType).toBe("rate_limit_error");
	});

	test("handles HTTP 200 application/json error payloads and in-stream SSE error events", async () => {
		const jsonErrUrl = startServer(() =>
			new Response(
				JSON.stringify({
					error: { message: "Upstream overloaded", code: 503, type: "server_error" },
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			),
		);
		const client1 = new OpenAICompatClient({ apiKey: "k", baseURL: jsonErrUrl });
		let caught1: unknown;
		try {
			await client1.chat.completions.create({
				model: "m",
				messages: [{ role: "user", content: "hi" }],
				stream: true,
			});
		} catch (e) {
			caught1 = e;
		}
		expect(caught1).toBeInstanceOf(OpenAICompatError);
		expect((caught1 as OpenAICompatError).status).toBe(503);
		expect((caught1 as OpenAICompatError).message).toContain("Upstream overloaded");

		activeServer?.stop(true);
		const sseErrUrl = startServer(() =>
			new Response(
				'data: {"choices":[{"delta":{"content":"part"}}]}\n\n' +
					'data: {"error":{"message":"Stream reset","code":502,"type":"bad_gateway"}}\n\n',
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			),
		);
		const provider2 = new OpenAIProvider({
			type: "openai",
			apiKey: "k",
			baseUrl: sseErrUrl,
			model: "m",
		});
		const events: CompletionEvent[] = [];
		for await (const ev of provider2.complete({
			model: "m",
			systemPrompt: "",
			messages: [{ type: "user", content: "hi" }],
			tools: [],
			maxTokens: 32,
		})) {
			events.push(ev);
		}
		expect(events.some((e) => e.type === "text" && e.content === "part")).toBe(true);
		const err = events.find((e) => e.type === "error");
		expect(err?.status).toBe(502);
		expect(err?.retryable).toBe(true);
		expect(err?.error).toContain("Stream reset");
	});

	test("synthesizes a chunk if a proxy ignores stream:true and replies with JSON completion", async () => {
		const baseURL = startServer(() =>
			new Response(
				JSON.stringify({
					id: "cmpl-sync",
					choices: [
						{
							index: 0,
							message: { role: "assistant", content: "sync fallback" },
							finish_reason: "stop",
						},
					],
					usage: { prompt_tokens: 4, completion_tokens: 2 },
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			),
		);
		const provider = new OpenAIProvider({
			type: "openai",
			apiKey: "k",
			baseUrl: baseURL,
			model: "m",
		});
		const text = await provider.completeSync({
			model: "m",
			systemPrompt: "",
			messages: [{ type: "user", content: "hi" }],
			tools: [],
			maxTokens: 32,
		});
		expect(text).toBe("sync fallback");
	});

	test("marks AbortSignal aborts as AbortError (non-retryable)", async () => {
		const baseURL = startServer(async () => {
			await new Promise((r) => setTimeout(r, 5_000));
			return new Response("ok");
		});
		const ac = new AbortController();
		setTimeout(() => ac.abort(), 25);

		const provider = new OpenAIProvider({
			type: "openai",
			apiKey: "k",
			baseUrl: baseURL,
			model: "m",
		});
		const events: CompletionEvent[] = [];
		for await (const ev of provider.complete({
			model: "m",
			systemPrompt: "",
			messages: [{ type: "user", content: "hi" }],
			tools: [],
			maxTokens: 32,
			signal: ac.signal,
		})) {
			events.push(ev);
		}
		const err = events.find((e) => e.type === "error");
		expect(err).toBeDefined();
		expect(err?.retryable).toBe(false);
	});

	test("abort during non-OK error-body read surfaces AbortError, not the HTTP error", async () => {
		// Server sends 500 headers, then dribbles the body slowly. The user
		// aborts mid-read: the request must come back as a non-retryable
		// AbortError instead of surfacing the retryable 500.
		const baseURL = startServer(() => {
			const body = new ReadableStream({
				start(controller) {
					controller.enqueue(new TextEncoder().encode("slow error body"));
					// never close: the body read stalls until abort
				},
			});
			return new Response(body, { status: 500, headers: { "content-type": "text/plain" } });
		});
		const ac = new AbortController();
		setTimeout(() => ac.abort(), 120);

		const provider = new OpenAIProvider({
			type: "openai",
			apiKey: "k",
			baseUrl: baseURL,
			model: "m",
		});
		const events: CompletionEvent[] = [];
		for await (const ev of provider.complete({
			model: "m",
			systemPrompt: "",
			messages: [{ type: "user", content: "hi" }],
			tools: [],
			maxTokens: 32,
			signal: ac.signal,
		})) {
			events.push(ev);
		}
		const err = events.find((e) => e.type === "error");
		expect(err).toBeDefined();
		expect(err?.retryable).toBe(false);
	});

	test("models.list() calls GET /models and powers healthCheck() / listModels()", async () => {
		let seenPath = "";
		let seenMethod = "";
		const baseURL = startServer((req) => {
			seenPath = new URL(req.url).pathname;
			seenMethod = req.method;
			return new Response(
				JSON.stringify({ data: [{ id: "model-a" }, { id: "model-b" }] }),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		});
		const provider = new OpenAIProvider({
			type: "openai",
			apiKey: "k",
			baseUrl: baseURL,
			model: "model-a",
		});
		expect(await provider.healthCheck()).toBe(true);
		expect(await provider.listModels()).toEqual(["model-a", "model-b"]);
		expect(seenPath).toBe("/v1/models");
		expect(seenMethod).toBe("GET");
	});

	test("empty apiKey does not throw in constructor and omits Authorization header", async () => {
		let seenAuth: string | null = "unset";
		const baseURL = startServer((req) => {
			seenAuth = req.headers.get("authorization");
			return new Response(
				'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			);
		});
		const client = new OpenAICompatClient({ apiKey: "", baseURL });
		const stream = await client.chat.completions.create({
			model: "local",
			messages: [{ role: "user", content: "hi" }],
			stream: true,
		});
		const chunks = [];
		for await (const c of stream) chunks.push(c);
		expect(chunks.length).toBe(1);
		expect(seenAuth).toBeNull();
	});
});

test("preserves reported misses, zero hits and absent cache counters", async () => {
	const usage = [
		{ prompt_cache_hit_tokens: 8, prompt_cache_miss_tokens: 2 },
		{ prompt_tokens_details: { cached_tokens: 0 } },
		{ prompt_tokens_details: { cached_tokens: 12 }, prompt_cache_miss_tokens: 0 },
		{ prompt_tokens_details: { cached_tokens: 99 }, prompt_cache_miss_tokens: -1 },
		{},
	];
	const baseUrl = startServer(() => {
		const counts = { prompt_tokens: 12, completion_tokens: 1, ...usage.shift() };
		return new Response(`data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":${JSON.stringify(counts)}}\n\ndata: [DONE]\n\n`,
			{ headers: { "content-type": "text/event-stream" } });
	});
	const provider = new OpenAIProvider({ type: "openai", apiKey: "test", baseUrl, model: "gpt-4o" });
	const seen = [];
	const count = usage.length;
	for (let i = 0; i < count; i++) {
		for await (const event of provider.complete({
			model: "gpt-4o", systemPrompt: "", messages: [{ type: "user", content: "count" }], tools: [], maxTokens: 8,
		})) {
			if (event.type === "done") seen.push([event.usage?.cacheHit, event.usage?.cacheMiss]);
		}
	}
	expect(seen).toEqual([[8, 2], [0, 12], [12, 0], [undefined, undefined], [undefined, undefined]]);
});

test("frames 1MB single-line SSE split into 1KB chunks without truncation", async () => {
	const payload = "q".repeat(1024 * 1024);
	const rawBytes = new TextEncoder().encode(
		`data: {"choices":[{"delta":{"content":"${payload}"}}]}\n\n` +
			`data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n` +
			"data: [DONE]\n\n",
	);
	const baseURL = startServer(() => {
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				for (let i = 0; i < rawBytes.length; i += 1024) {
					controller.enqueue(rawBytes.subarray(i, i + 1024));
				}
				controller.close();
			},
		});
		return new Response(stream, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
	});
	const provider = new OpenAIProvider({ type: "openai", apiKey: "k", baseUrl: baseURL, model: "gpt-4o" });
	let received = "";
	for await (const ev of provider.complete({
		model: "gpt-4o",
		systemPrompt: "",
		messages: [{ type: "user", content: "big" }],
		tools: [],
		maxTokens: 16,
	})) {
		if (ev.type === "text" && ev.content) received += ev.content;
	}
	expect(received.length).toBe(payload.length);
	expect(received).toBe(payload);
});

test("createIdleTimedReader allows slow active chunks and errors on true stall", async () => {
	const stream = new ReadableStream<string>({
		async start(controller) {
			controller.enqueue("chunk-1");
			await new Promise((r) => setTimeout(r, 45));
			controller.enqueue("chunk-2");
			// stall indefinitely after chunk-2
		},
	});
	const timed = createIdleTimedReader(stream.getReader(), 80);
	try {
		expect((await timed.read()).value).toBe("chunk-1");
		expect((await timed.read()).value).toBe("chunk-2");
		let caught: unknown;
		try {
			await timed.read();
		} catch (err) {
			caught = err;
		}
		expect((caught as Error)?.name).toBe("StreamIdleTimeoutError");
	} finally {
		timed.dispose();
	}
});

test("createIdleTimedReader stamps AbortError name on custom abort reasons", async () => {
	// A watchdog aborts with a plain Error reason: without stamping, the
	// reason's name stays "Error" and retryFieldsFromError would classify
	// this deliberate abort as retryable.
	const ac = new AbortController();
	ac.abort(new Error("watchdog"));
	const err = (await createIdleTimedReader(new ReadableStream({
		start(c) {
			c.close();
		},
	}).getReader(), 80, ac.signal).read().catch((e: unknown) => e)) as Error;
	expect(err.name).toBe("AbortError");
});

test("createIdleTimedReader handles readonly-name DOMException abort reasons", async () => {
	// DOMException.name is readonly in Bun: stamping it in place throws a
	// TypeError. The copy-based makeAbortError must still classify it.
	const ac = new AbortController();
	ac.abort(new DOMException("timed out", "TimeoutError"));
	const err = (await createIdleTimedReader(new ReadableStream({
		start(c) {
			c.close();
		},
	}).getReader(), 80, ac.signal).read().catch((e: unknown) => e)) as Error;
	expect(err.name).toBe("AbortError");
	expect(err.message).toBe("timed out");
});

test("surfaces mid-stream ECONNRESET socket drop cleanly without hanging", async () => {
	const httpServer = createServer((_req, res) => {
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
		setTimeout(() => {
			res.socket?.destroy(new Error("ECONNRESET"));
		}, 15);
	});
	await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
	const addr = httpServer.address() as { port: number };
	try {
		const provider = new OpenAIProvider({
			type: "openai",
			apiKey: "k",
			baseUrl: `http://127.0.0.1:${addr.port}/v1`,
			model: "gpt-4o",
		});
		const events: CompletionEvent[] = [];
		for await (const ev of provider.complete({
			model: "gpt-4o",
			systemPrompt: "",
			messages: [{ type: "user", content: "drop" }],
			tools: [],
			maxTokens: 16,
		})) {
			events.push(ev);
		}
		expect(events.some((e) => e.type === "text" && e.content === "partial")).toBe(true);
		expect(events.some((e) => e.type === "error")).toBe(true);
	} finally {
		httpServer.close();
	}
});

test("OpenAIProvider flushes coalesced second-batch text within ~50ms during provider pause", async () => {
	const encoder = new TextEncoder();
	const baseURL = startServer(() => {
		const stream = new ReadableStream<Uint8Array>({
			async start(controller) {
				controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"first-"}}]}\n\n'));
				await new Promise((r) => setTimeout(r, 5));
				controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"buffered"}}]}\n\n'));
				await new Promise((r) => setTimeout(r, 600));
				controller.enqueue(encoder.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'));
				controller.enqueue(encoder.encode("data: [DONE]\n\n"));
				controller.close();
			},
		});
		return new Response(stream, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
	});
	const provider = new OpenAIProvider({ type: "openai", apiKey: "k", baseUrl: baseURL, model: "gpt-4o" });
	const it = provider.complete({
		model: "gpt-4o",
		systemPrompt: "",
		messages: [{ type: "user", content: "pause" }],
		tools: [],
		maxTokens: 16,
	});
	try {
		const first = await it.next();
		expect(first.value).toEqual({ type: "text", content: "first-" });
		const t0 = performance.now();
		const second = await it.next();
		const elapsed = performance.now() - t0;
		expect(second.value).toEqual({ type: "text", content: "buffered" });
		expect(elapsed).toBeLessThan(350);
	} finally {
		await it.return(undefined);
	}
});

test("a placeholder zero miss count cannot turn a partial prompt hit into 100 percent", async () => {
	const usage = { prompt_tokens: 1000, completion_tokens: 7, prompt_cache_miss_tokens: 0,
		prompt_tokens_details: { cached_tokens: 800 } };
	const baseUrl = startServer(() => new Response(
		"data: " + JSON.stringify({ choices: [], usage }) + "\n\ndata: [DONE]\n\n",
		{ headers: { "Content-Type": "text/event-stream" } },
	));
	const provider = new OpenAIProvider({ type: "openai", apiKey: "local-test", model: "gpt-4o", baseUrl });
	const events: CompletionEvent[] = [];
	for await (const e of provider.complete({
		model: "gpt-4o", systemPrompt: "test", messages: [{ type: "user", content: "hello" }], tools: [], maxTokens: 64,
	})) events.push(e);
	expect(events.find(e => e.type === "done")?.usage).toMatchObject({ input: 1000, cacheHit: 800, cacheMiss: 200 });
});
