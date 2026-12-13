#!/usr/bin/env bun
import { ZenithProvider } from "../src/provider/zenith.ts";
// Hermetic smoke test for the Responses-API provider. The fetch seam is mocked;
// this never contacts Zenith or any other external service.
import type { CompletionEvent, CompletionRequest } from "../src/types/core.ts";

let pass = 0;
let fail = 0;
function check(name: string, condition: boolean): void {
	if (condition) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

const request: CompletionRequest = {
	model: "zenith/codex-test",
	systemPrompt: "Be concise.",
	messages: [
		{ type: "user", content: "inspect this" },
		{
			type: "assistant",
			content: "I will inspect it.",
			toolCalls: [{ id: "call-1", name: "Read", input: { file_path: "/tmp/x" } }],
		},
		{ type: "tool_result", toolCallId: "call-1", toolName: "Read", content: "ok" },
	],
	tools: [
		{
			name: "Read",
			description: "Read a file",
			parametersJsonSchema: { type: "object" },
		},
	],
	maxTokens: 200,
	reasoningEffort: "max",
	toolChoice: "required",
};

async function collect(provider: ZenithProvider, currentRequest: CompletionRequest = request): Promise<CompletionEvent[]> {
	const events: CompletionEvent[] = [];
	for await (const event of provider.complete(currentRequest)) events.push(event);
	return events;
}

async function main(): Promise<void> {
	const originalFetch = globalThis.fetch;
	let captured: { url: string; init?: RequestInit } | undefined;
	globalThis.fetch = (async (input, init) => {
		captured = { url: String(input), init };
		return new Response(
			JSON.stringify({
				output: [
					{ type: "message", phase: "commentary", content: [{ type: "output_text", text: "Checking…" }] },
					{
						type: "reasoning",
						summary: [
							{ type: "summary_text", text: "Planning the inspection." },
							{ type: "unknown", text: "must not leak" },
						],
						content: [{ type: "reasoning_text", text: "must not be appended" }],
					},
					{
						type: "reasoning",
						content: [
							{ type: "reasoning_text", text: "Fallback reasoning." },
							{ type: "unknown", text: "must not leak" },
						],
					},
					{ type: "message", content: [{ type: "output_text", text: "Done." }] },
					{ type: "function_call", call_id: "call-2", name: "Glob", arguments: '{"pattern":"*.ts"}' },
				],
				usage: { input_tokens: 12, output_tokens: 7 },
			}),
			{ status: 200, headers: { "content-type": "application/json" } },
		);
	}) as typeof fetch;
	try {
		const provider = new ZenithProvider({
			type: "zenith",
			apiKey: "zenith-test-key",
			baseUrl: "https://zenith.test/v1/",
			model: request.model,
		});
		const events = await collect(provider);
		const body = JSON.parse(String(captured?.init?.body)) as Record<string, unknown>;
		const input = body.input as Array<Record<string, unknown>>;
		const tools = body.tools as Array<Record<string, unknown>>;
		check("posts to the normalized Responses endpoint", captured?.url === "https://zenith.test/v1/responses");
		check("sends the bearer key", (captured?.init?.headers as Record<string, string>)?.Authorization === "Bearer zenith-test-key");
		check("sends instructions separately from conversation input", body.instructions === "Be concise." && input.length === 4);
		check("maps tools to Responses function definitions", tools[0]?.type === "function" && tools[0]?.name === "Read");
		check("forwards required tool choice", body.tool_choice === "required");
		check("maps commentary to thinking", events.some((event) => event.type === "thinking" && event.content === "Checking…"));
		const thinking = events.filter((event) => event.type === "thinking").map((event) => event.content ?? "");
		check("maps only known reasoning summary parts to thinking", thinking.includes("Planning the inspection."));
		check("uses reasoning content as a fallback", thinking.includes("Fallback reasoning."));
		check("does not leak unknown or lower-priority reasoning parts", thinking.every((text) => !text.includes("must not")));
		check("maps final message to text", events.some((event) => event.type === "text" && event.content === "Done."));
		const call = events.find((event) => event.type === "tool_call");
		check("parses function-call arguments", call?.toolCall?.name === "Glob" && call.toolCall.input.pattern === "*.ts");
		const done = events.find((event) => event.type === "done");
		check("reports usage on done", done?.usage?.input === 12 && done.usage.output === 7);
		await collect(provider, { ...request, tools: [] });
		const noToolsBody = JSON.parse(String(captured?.init?.body)) as Record<string, unknown>;
		check("omits tool choice when no tools are sent", noToolsBody.tool_choice === undefined);

		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ error: { message: "rate limited" } }), { status: 429 })
		) as unknown as typeof fetch;
		const errorEvents = await collect(provider);
		const error = errorEvents.find((event) => event.type === "error");
		check("surfaces provider error and retryability", error?.error === "rate limited" && error.status === 429 && error.retryable === true);
	} finally {
		globalThis.fetch = originalFetch;
	}

	console.error(`\nsmoke-zenith: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

void main();
