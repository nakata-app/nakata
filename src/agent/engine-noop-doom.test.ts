import { describe, expect, test } from "bun:test";
import { runAgent, type EngineEvent, type RunAgentOptions } from "./engine.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { CompletionEvent } from "../types/core.ts";

function provider(complete: LLMProvider["complete"]): LLMProvider {
	return { type: "openai" as never, model: "mock", complete,
		completeSync: async () => "", healthCheck: async () => true, listModels: async () => [] };
}
function options(complete: LLMProvider["complete"], extra: Partial<RunAgentOptions> = {}): RunAgentOptions {
	return { provider: provider(complete), model: "mock", systemPrompt: "", maxTokens: 32,
		tools: [], messages: [{ type: "user", content: "Do the thing." }],
		executeTool: async () => ({ content: "ok" }), maxTurns: 8, ...extra };
}
async function collect(opts: RunAgentOptions): Promise<EngineEvent[]> {
	const events: EngineEvent[] = [];
	for await (const event of runAgent(opts)) events.push(event);
	return events;
}
const noopCall = (id: string, command = "true"): CompletionEvent => ({
	type: "tool_call", toolCall: { id, name: "Bash", input: { command } },
});
const readCall = (id: string): CompletionEvent => ({
	type: "tool_call", toolCall: { id, name: "Read", input: { path: "x" } },
});
const stop: CompletionEvent = { type: "done", stopReason: "stop" };
const toolStop: CompletionEvent = { type: "done", stopReason: "tool_calls" };

function toolResultContents(events: EngineEvent[]): string[] {
	return events
		.filter((e) => e.type === "tool_result")
		.map((e) => (e.type === "tool_result" ? (e.toolResult?.content ?? "") : ""));
}

describe("doom-loop no-op handling", () => {
	test("pure no-op turns steer with no-op text, not 'use the preceding result'", async () => {
		let turn = 0;
		const events = await collect(options(async function* () {
			if (++turn <= 3) { yield noopCall(`n${turn}`); yield toolStop; }
			else { yield { type: "text", content: "Finished." }; yield stop; }
		}));
		const contents = toolResultContents(events);
		// First strike skips the turn: the skip reason must name no-ops.
		expect(contents.some((c) => c.includes("no-op"))).toBe(true);
		// The classic message is meaningless on empty results and must not appear.
		expect(contents.some((c) => c.includes("use the preceding result"))).toBe(false);
		// First strike steers instead of killing: the run reaches the answer.
		expect(events.some((e) => e.type === "done")).toBe(true);
	});

	test("no-op filler does not mask real calls: mixed turns sign by the real calls", async () => {
		let turn = 0;
		const events = await collect(options(async function* () {
			if (turn === 0) { turn++; yield noopCall("n1"); yield readCall("r1"); yield toolStop; }
			else if (turn === 1) { turn++; yield readCall("r2"); yield toolStop; }
			else if (turn === 2) { turn++; yield noopCall("n3"); yield readCall("r3"); yield toolStop; }
			else { yield { type: "text", content: "Finished." }; yield stop; }
		}));
		const contents = toolResultContents(events);
		// Three turns with the same effective signature (Read:x) strike once.
		expect(contents.some((c) => c.includes("Repeated tool call skipped by the doom-loop guard"))).toBe(true);
	});

	test("a real call between no-op turns resets the no-op streak", async () => {
		let turn = 0;
		const events = await collect(options(async function* () {
			if (turn === 0) { turn++; yield noopCall("n1"); yield toolStop; }
			else if (turn === 1) { turn++; yield readCall("r1"); yield toolStop; }
			else if (turn === 2) { turn++; yield noopCall("n2"); yield toolStop; }
			else { yield { type: "text", content: "Finished." }; yield stop; }
		}));
		const contents = toolResultContents(events);
		expect(contents.some((c) => c.includes("no-op") || c.includes("doom"))).toBe(false);
		expect(events.some((e) => e.type === "done")).toBe(true);
	});

	test("recognized no-op forms: colon, bare echo, quoted empty echo", async () => {
		for (const command of [":", "echo", "echo \"\"", "echo ''", "  true  "]) {
			let turn = 0;
			const events = await collect(options(async function* () {
				if (++turn <= 3) { yield noopCall(`n${turn}`, command); yield toolStop; }
				else { yield { type: "text", content: "Finished." }; yield stop; }
			}));
			expect(toolResultContents(events).some((c) => c.includes("no-op"))).toBe(true);
		}
	});

	test("lookalikes with arguments are NOT no-ops", async () => {
		let turn = 0;
		const events = await collect(options(async function* () {
			if (++turn <= 3) { yield noopCall(`n${turn}`, "echo hello"); yield toolStop; }
			else { yield { type: "text", content: "Finished." }; yield stop; }
		}));
		const contents = toolResultContents(events);
		expect(contents.some((c) => c.includes("Skipped no-op"))).toBe(false);
		expect(contents.some((c) => c.includes("use the preceding result"))).toBe(true);
	});
});
