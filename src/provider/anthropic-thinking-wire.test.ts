// Anthropic wire-contract P0 regressions (Claude Code parity audit, 2026-10-31):
//  1. tool_choice "required" must serialize as {type:"any"} — Anthropic has no
//     "required" type and rejects it with a 400, breaking every forced-tool turn.
//  2. signature_delta must be captured and the signed thinking block must
//     round-trip on the next request, or the reasoning chain is dropped every
//     tool turn (and unsigned echoes are a guaranteed 400).
//  3. Unparseable tool arguments must surface as argsError, never a silent {} run.

import { afterEach, describe, expect, test } from "bun:test";
import { AnthropicProvider, toAnthropicMessages } from "./anthropic.ts";
import type { CompletionEvent, CompletionRequest } from "../types/core.ts";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

function sse(events: unknown[]): Response {
	return new Response(
		events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(""),
		{ status: 200, headers: { "content-type": "text/event-stream" } },
	);
}

function makeRequest(overrides: Partial<CompletionRequest> = {}): CompletionRequest {
	return {
		model: "claude-sonnet-4-5",
		systemPrompt: "Test system",
		messages: [{ type: "user", content: "hi" }],
		tools: [],
		maxTokens: 1024,
		...overrides,
	};
}

function makeProvider(): AnthropicProvider {
	return new AnthropicProvider({
		type: "anthropic",
		model: "claude-sonnet-4-5",
		apiKey: "test-placeholder-not-real",
		baseUrl: "https://api.anthropic.com",
	});
}

describe("Anthropic tool_choice mapping", () => {
	test('"required" serializes as {type:"any"}, never the invalid "required"', async () => {
		let body: Record<string, unknown> | undefined;
		globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
			body = JSON.parse(String(init?.body));
			return sse([{ type: "message_stop" }]);
		}) as typeof fetch;
		const tool = { name: "search", description: "s", parametersJsonSchema: { type: "object" } };
		const events: CompletionEvent[] = [];
		for await (const ev of makeProvider().complete(
			makeRequest({ tools: [tool], toolChoice: "required" }),
		)) events.push(ev);
		expect(events.map(e => e.type)).not.toContain("error");
		expect(body?.tool_choice).toEqual({ type: "any" });
	});

	test('"none" and "auto" keep their valid Anthropic types', async () => {
		for (const [choice, wire] of [["none", { type: "none" }], ["auto", { type: "auto" }]] as const) {
			let body: Record<string, unknown> | undefined;
			globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
				body = JSON.parse(String(init?.body));
				return sse([{ type: "message_stop" }]);
			}) as typeof fetch;
			const tool = { name: "search", description: "s", parametersJsonSchema: { type: "object" } };
			for await (const _ev of makeProvider().complete(
				makeRequest({ tools: [tool], toolChoice: choice }),
			)) { /* drain */ }
			expect(body?.tool_choice).toEqual(wire);
		}
	});
});

describe("Anthropic thinking signature round-trip", () => {
	test("signature_delta is emitted as a thinkingSignature seal event", async () => {
		globalThis.fetch = (async () => sse([
			{ type: "message_start", message: { usage: { input_tokens: 5 } } },
			{ type: "content_block_start", index: 0, content_block: { type: "thinking" } },
			{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hmm" } },
			{ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "SIGNATURE_ABC" } },
			{ type: "content_block_stop", index: 0 },
			{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
			{ type: "message_stop" },
		])) as unknown as typeof fetch;
		const events: CompletionEvent[] = [];
		for await (const ev of makeProvider().complete(makeRequest())) events.push(ev);
		expect(events).toContainEqual({ type: "thinking", content: "hmm" });
		expect(events).toContainEqual({ type: "thinking", thinkingSignature: "SIGNATURE_ABC" });
	});

	test("assistant thinking block is echoed with its signature; unsigned thinking is dropped", () => {
		const signed = toAnthropicMessages([
			{
				type: "assistant",
				content: "answer",
				thinking: "reasoning text",
				thinkingSignature: "SIG1",
			} as never,
		]);
		expect(signed[0]?.content).toEqual([
			{ type: "thinking", thinking: "reasoning text", signature: "SIG1" },
			{ type: "text", text: "answer" },
		]);
		const unsigned = toAnthropicMessages([
			{ type: "assistant", content: "answer", thinking: "reasoning text" } as never,
		]);
		expect(unsigned[0]?.content).toEqual([{ type: "text", text: "answer" }]);
	});
});

describe("Anthropic prompt-cache breakpoints and TTL", () => {
	async function captureRequest(baseUrl: string) {
		let body: Record<string, unknown> | undefined;
		let headers: Record<string, string> | undefined;
		globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
			body = JSON.parse(String(init?.body));
			headers = init?.headers as Record<string, string>;
			return sse([{ type: "message_stop" }]);
		}) as unknown as typeof fetch;
		const provider = new AnthropicProvider({
			type: "anthropic",
			model: "claude-sonnet-4-5",
			apiKey: "test-placeholder-not-real",
			baseUrl,
		});
		const tool = { name: "search", description: "s", parametersJsonSchema: { type: "object" } };
		for await (const _ev of provider.complete(
			makeRequest({ tools: [tool], messages: [{ type: "user", content: "hi" }] }),
		)) { /* drain */ }
		return { body: body!, headers: headers! };
	}

	test("native host: 1h TTL on every breakpoint + extended-cache-ttl beta header", async () => {
		const { body, headers } = await captureRequest("https://api.anthropic.com");
		const oneHour = { type: "ephemeral", ttl: "1h" };
		expect((body.system as Record<string, unknown>[])[0]?.cache_control).toEqual(oneHour);
		expect((body.tools as Record<string, unknown>[])[0]?.cache_control).toEqual(oneHour);
		const msgs = body.messages as { content: Record<string, unknown>[] }[];
		const tailBlocks = msgs[msgs.length - 1]!.content;
		expect(tailBlocks[tailBlocks.length - 1]?.cache_control).toEqual(oneHour);
		expect(headers["anthropic-beta"]).toBe("extended-cache-ttl-2025-04-11");
	});

	test("compatible proxy host: rolling breakpoint but no TTL and no beta header", async () => {
		const { body, headers } = await captureRequest("https://api.minimax.io/anthropic");
		const plain = { type: "ephemeral" };
		expect((body.system as Record<string, unknown>[])[0]?.cache_control).toEqual(plain);
		const msgs = body.messages as { content: Record<string, unknown>[] }[];
		const tailBlocks = msgs[msgs.length - 1]!.content;
		expect(tailBlocks[tailBlocks.length - 1]?.cache_control).toEqual(plain);
		expect(headers["anthropic-beta"]).toBeUndefined();
	});
});

describe("Anthropic broken tool_use guard", () => {
	test("unparseable tool arguments mark the call with argsError instead of a silent {}", async () => {
		globalThis.fetch = (async () => sse([
			{ type: "message_start", message: { usage: { input_tokens: 5 } } },
			{ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_1", name: "search" } },
			{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"q\": unende" } },
			{ type: "content_block_stop", index: 0 },
			{ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } },
			{ type: "message_stop" },
		])) as unknown as typeof fetch;
		const events: CompletionEvent[] = [];
		for await (const ev of makeProvider().complete(makeRequest())) events.push(ev);
		const call = events.find(e => e.type === "tool_call")?.toolCall;
		expect(call).toBeDefined();
		expect(call?.input).toEqual({});
		expect(call?.argsError).toContain("unparseable");
		expect(call?.argsError).toContain("{\"q\": unende");
	});

	test("well-formed arguments parse normally with no argsError", async () => {
		globalThis.fetch = (async () => sse([
			{ type: "message_start", message: { usage: { input_tokens: 5 } } },
			{ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_1", name: "search" } },
			{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"q\":\"ok\"}" } },
			{ type: "content_block_stop", index: 0 },
			{ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } },
			{ type: "message_stop" },
		])) as unknown as typeof fetch;
		const events: CompletionEvent[] = [];
		for await (const ev of makeProvider().complete(makeRequest())) events.push(ev);
		const call = events.find(e => e.type === "tool_call")?.toolCall;
		expect(call?.input).toEqual({ q: "ok" });
		expect(call?.argsError).toBeUndefined();
	});
});
