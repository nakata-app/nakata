import { afterEach, expect, test } from "bun:test";
import type { CompletionRequest } from "../types/core.ts";
import { OpenAIProvider } from "./openai.ts";

const originalFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = originalFetch;
});

const chunk = (payload: unknown) => `data: ${JSON.stringify(payload)}\n\n`;

test("a trailing usage chunk with a null finish_reason reports a terminal stop reason", async () => {
	// Observed 2026-10-28 (ollama/deepseek-v4-flash): the stream ended with a
	// usage-only chunk and no finish_reason. The transport already treats that
	// usage chunk as a completion signal, but reported stopReason=undefined, so
	// the engine classified a finished turn as an EOF cut and dropped any
	// complete tool calls with "provider stream ended without a stop reason".
	const body =
		chunk({
			id: "cmpl-1",
			object: "chat.completion.chunk",
			created: 0,
			model: "test-model",
			choices: [
				{ index: 0, delta: { content: "Merhaba" }, finish_reason: null },
			],
		}) +
		chunk({
			id: "cmpl-1",
			object: "chat.completion.chunk",
			created: 0,
			model: "test-model",
			choices: [],
			usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
		}) +
		"data: [DONE]\n\n";

	globalThis.fetch = (async () =>
		new Response(body, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		})) as unknown as typeof fetch;

	const provider = new OpenAIProvider({
		type: "openai",
		model: "test-model",
		apiKey: "test-placeholder-not-real",
		baseUrl: "https://example.invalid/v1",
	});
	const request: CompletionRequest = {
		model: "test-model",
		systemPrompt: "Test system",
		messages: [{ type: "user", content: "Selam" }],
		tools: [],
		maxTokens: 1024,
	};

	const stops: (string | undefined)[] = [];
	for await (const event of provider.complete(request)) {
		if (event.type === "done") stops.push(event.stopReason);
	}

	expect(stops).toEqual(["stop"]);
});
