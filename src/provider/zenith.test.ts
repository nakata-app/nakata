import { afterEach, expect, test } from "bun:test";
import type { CompletionRequest } from "../types/core.ts";
import { runAgent } from "../agent/engine.ts";
import { ZenithProvider } from "./zenith.ts";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

test("Astra desteklenen yüksek düşünme seviyesini kaybetmez", async () => {
	let body: Record<string, any> = {};
	globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
		body = JSON.parse(String(init?.body));
		return Response.json({ output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] });
	}) as typeof fetch;
	for (const [model, requested, expected] of [
		["gpt-6-astra", "medium", "medium"],
		["gpt-6-astra", "high", "high"],
		["gpt-6-astra", "xhigh", "xhigh"],
		["gpt-6-astra", "max", "max"],
		["gpt-6-astra", "ultracode", "max"],
		["gpt-6-sol", "medium", "medium"],
		["gpt-6-sol", "max", "max"],
		["gpt-6-sol", "ultracode", "max"],
		["gpt-6-luna", "medium", "medium"],
		["gpt-6-luna", "max", "max"],
		["gpt-6-luna", "ultracode", "max"],
		["gpt-5-6-luna", "medium", "medium"],
		["gpt-5-6-luna", "xhigh", "xhigh"],
		["gpt-5-6-luna", "max", "max"],
		["gpt-5-6-luna", "ultracode", "max"],
		["grok-4-5", "max", "high"],
		["grok-4-5", "xhigh", "high"],
		["grok-4-5", "ultracode", "high"],
	] as const) {
		const provider = new ZenithProvider({ type: "zenith", model, baseUrl: "https://zenith.test/v1", apiKey: "test" });
		const request: CompletionRequest = { model, systemPrompt: "", messages: [], tools: [], maxTokens: 100, reasoningEffort: requested };
		await provider.completeSync(request);
		expect(body.reasoning.effort).toBe(expected);
	}
});

test("Responses end_turn is preserved as semantic continuation state", async () => {
	for (const endTurn of [false, true] as const) {
		globalThis.fetch = (async () => Response.json({
			model: "gpt-6-astra",
			end_turn: endTurn,
			output: [{ type: "message", content: [{ type: "output_text", text: "status" }] }],
			usage: { input_tokens: 1, output_tokens: 1 },
		})) as unknown as typeof fetch;
		const provider = new ZenithProvider({ type: "zenith", model: "gpt-6-astra", baseUrl: "https://zenith.test/v1", apiKey: "test" });
		const events = [];
		for await (const event of provider.complete({ model: "gpt-6-astra", systemPrompt: "", messages: [], tools: [], maxTokens: 100 })) events.push(event);
		expect(events.find((event) => event.type === "done")?.endTurn).toBe(endTurn);
	}
});

test("missing Responses end_turn remains unknown", async () => {
	globalThis.fetch = (async () => Response.json({
		model: "gpt-6-astra",
		output: [{ type: "message", content: [{ type: "output_text", text: "status" }] }],
	})) as unknown as typeof fetch;
	const provider = new ZenithProvider({ type: "zenith", model: "gpt-6-astra", baseUrl: "https://zenith.test/v1", apiKey: "test" });
	const events = [];
	for await (const event of provider.complete({ model: "gpt-6-astra", systemPrompt: "", messages: [], tools: [], maxTokens: 100 })) events.push(event);
	expect(events.find((event) => event.type === "done")?.endTurn).toBeUndefined();
});

test("SSE response.completed preserves end_turn=false and requests streaming", async () => {
	let body: Record<string, unknown> = {};
	const sse = [
		'event: response.output_item.done\ndata: {"type":"response.output_item.done","item":{"type":"message","content":[{"type":"output_text","text":"Trying another route."}]}}',
		'event: response.completed\ndata: {"type":"response.completed","response":{"model":"gpt-6-astra","end_turn":false,"usage":{"input_tokens":3,"output_tokens":4}}}',
		"",
	].join("\n\n");
	globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
		body = JSON.parse(String(init?.body));
		return new Response(sse, { headers: { "content-type": "text/event-stream" } });
	}) as unknown as typeof fetch;
	const provider = new ZenithProvider({ type: "zenith", model: "gpt-6-astra", baseUrl: "https://zenith.test/v1", apiKey: "test" });
	const events = [];
	for await (const event of provider.complete({ model: "gpt-6-astra", systemPrompt: "", messages: [], tools: [], maxTokens: 100 })) events.push(event);
	expect(body.stream).toBe(true);
	expect(events.find((event) => event.type === "text")?.content).toBe("Trying another route.");
	expect(events.find((event) => event.type === "done")?.endTurn).toBe(false);
	expect(events.find((event) => event.type === "done")?.usage).toEqual({ input: 3, output: 4 });
});

test("Zenith end_turn=false drives a second engine sampling request end-to-end", async () => {
	let calls = 0;
	globalThis.fetch = (async () => {
		calls++;
		const text = calls === 1 ? "First route failed; trying another." : "Alternate route solved it.";
		const endTurn = calls !== 1;
		const sse = [
			`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", item: { type: "message", content: [{ type: "output_text", text }] } })}`,
			`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { model: "gpt-6-astra", end_turn: endTurn, usage: { input_tokens: 2, output_tokens: 2 } } })}`,
			"",
		].join("\n\n");
		return new Response(sse, { headers: { "content-type": "text/event-stream" } });
	}) as unknown as typeof fetch;
	const provider = new ZenithProvider({ type: "zenith", model: "gpt-6-astra", baseUrl: "https://zenith.test/v1", apiKey: "test" });
	const events = [];
	for await (const event of runAgent({
		provider, model: "gpt-6-astra", systemPrompt: "", maxTokens: 100,
		tools: [], executeTool: async () => ({ content: "unused" }),
		messages: [{ type: "user", content: "Solve it." }], maxTurns: 4,
	})) events.push(event);
	expect(calls).toBe(2);
	expect(events.filter((event) => event.type === "turn_done")).toHaveLength(1);
	expect(events.find((event) => event.type === "done")?.outcome).toBe("VERIFIED");
});
