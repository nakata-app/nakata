import { describe, expect, test } from "bun:test";
import { runAgent, type EngineEvent, type RunAgentOptions } from "./engine.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { CompletionEvent } from "../types/core.ts";

function mockProvider(complete: LLMProvider["complete"]): LLMProvider {
	return {
		type: "openai" as never,
		model: "mock",
		complete,
		completeSync: async () => "",
		healthCheck: async () => true,
		listModels: async () => [],
	};
}

const editTool = [{ name: "Edit", description: "edit", parametersJsonSchema: { type: "object" } }];

function editCall(): CompletionEvent {
	return { type: "tool_call", toolCall: { id: "edit-1", name: "Edit", input: { file_path: "x" } } };
}

async function collect(opts: RunAgentOptions): Promise<EngineEvent[]> {
	const events: EngineEvent[] = [];
	for await (const event of runAgent(opts)) events.push(event);
	return events;
}

function baseOptions(complete: LLMProvider["complete"], executeTool: RunAgentOptions["executeTool"]): RunAgentOptions {
	return {
		provider: mockProvider(complete),
		model: "mock",
		systemPrompt: "",
		maxTokens: 64,
		tools: editTool,
		messages: [{ type: "user", content: "Apply the edit and finish." }],
		executeTool,
		maxTurns: 8,
	};
}

describe("post-tool provider failure recovery", () => {
	test("retryable timeout after a committed mutation reconciles tool-free and does not replay it", async () => {
		let pass = 0;
		let toolRuns = 0;
		const toolsSeen: number[] = [];
		const events = await collect(baseOptions(async function* (request) {
			pass++;
			toolsSeen.push(request.tools.length);
			if (pass === 1) { yield editCall(); yield { type: "done", stopReason: "tool_calls" }; return; }
			if (pass === 2) { yield { type: "error", error: "upstream request timed out", retryable: true }; return; }
			expect(request.tools).toHaveLength(0);
			expect(request.messages.some(m => m.type === "system" && m.content.includes("Do not repeat or replay"))).toBe(true);
			yield { type: "text", content: "Recovered final answer." };
			yield { type: "done", stopReason: "stop" };
		}, async () => { toolRuns++; return { content: "edited once" }; }));
		expect(toolRuns).toBe(1);
		expect(toolsSeen).toEqual([1, 1, 0]);
		expect(events.some(e => e.type === "error")).toBe(false);
		expect(events.some(e => e.type === "lifecycle" && e.lifecycle?.reason === "post_tool_provider_failure")).toBe(true);
		expect(events.find(e => e.type === "done")?.outcome).toBe("VERIFIED");
	});

	test("non-retryable provider failures remain terminal after a tool", async () => {
		let pass = 0;
		const events = await collect(baseOptions(async function* () {
				if (++pass === 1) { yield editCall(); yield { type: "done", stopReason: "tool_calls" }; return; }
				yield { type: "error", error: "unauthorized", retryable: false, status: 401 };
		}, async () => ({ content: "edited" })));
		expect(pass).toBe(2);
		expect(events.find(e => e.type === "error")?.error).toContain("unauthorized");
		expect(events.some(e => e.type === "done")).toBe(false);
	});

	test("partial visible output makes a retryable failure terminal instead of duplicating prose", async () => {
		let pass = 0;
		const events = await collect(baseOptions(async function* () {
			if (++pass === 1) { yield editCall(); yield { type: "done", stopReason: "tool_calls" }; return; }
			yield { type: "text", content: "partial answer" };
			yield { type: "error", error: "request timed out", retryable: true };
		}, async () => ({ content: "edited" })));
		expect(pass).toBe(2);
		expect(events.filter(e => e.type === "text").map(e => e.content).join("")).toContain("partial answer");
		expect(events.find(e => e.type === "error")?.error).toContain("timed out");
	});

	test("explicit continuation from recovery restores normal tools on the following pass", async () => {
		let pass = 0;
		let toolRuns = 0;
		const toolsSeen: number[] = [];
		const events = await collect(baseOptions(async function* (request) {
			pass++;
			toolsSeen.push(request.tools.length);
			if (pass === 1) { yield editCall(); yield { type: "done", stopReason: "tool_calls" }; return; }
			if (pass === 2) { yield { type: "error", error: "socket connection was closed", retryable: true }; return; }
			if (pass === 3) {
				expect(request.tools).toHaveLength(0);
				yield { type: "text", content: "I will continue." };
				yield { type: "done", stopReason: "stop" };
				return;
			}
			expect(request.tools).toHaveLength(1);
			yield { type: "text", content: "Finished after continuation." };
			yield { type: "done", stopReason: "stop" };
		}, async () => { toolRuns++; return { content: "edited once" }; }));
		expect(toolRuns).toBe(1);
		expect(toolsSeen).toEqual([1, 1, 0, 1]);
		expect(events.some(e => e.type === "error")).toBe(false);
		expect(events.find(e => e.type === "done")?.outcome).toBe("VERIFIED");
	});
});
