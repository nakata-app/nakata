import { describe, expect, it } from "bun:test";
import { runAgent, type EngineEvent } from "./engine.ts";
import type { CompletionEvent } from "../types/core.ts";
import type { LLMProvider } from "../provider/provider.ts";

function oversizedToolBatchProvider(): LLMProvider {
	return {
		type: "openai" as never,
		model: "mock",
		async *complete(): AsyncGenerator<CompletionEvent> {
			for (let i = 0; i < 65; i++) {
				yield {
					type: "tool_call",
					toolCall: { id: `call-${i}`, name: "noop", input: {} },
				};
			}
			yield { type: "done", stopReason: "tool_use" };
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["mock"]; },
	};
}

function incompleteToolBatchProvider(): LLMProvider {
	return {
		type: "openai" as never,
		model: "mock",
		async *complete(): AsyncGenerator<CompletionEvent> {
			yield {
				type: "tool_call",
				toolCall: { id: "partial-call", name: "noop", input: {} },
			};
			// Simulate a provider transport ending without a terminal done frame.
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["mock"]; },
	};
}

const noopTool = {
	name: "noop",
	description: "noop",
	parametersJsonSchema: { type: "object", properties: {} },
};

describe("provider tool-call batch cap", () => {
	it("rejects an oversized sealed batch before any call reaches execution or completed history", async () => {
		let executions = 0;
		const events: EngineEvent[] = [];
		for await (const ev of runAgent({
			provider: oversizedToolBatchProvider(),
			systemPrompt: "",
			model: "mock",
			maxTokens: 1024,
			tools: [noopTool],
			executeTool: async () => {
				executions++;
				return { content: "ok" };
			},
			messages: [{ type: "user", content: "call tools" }],
			maxTurns: 2,
		})) {
			events.push(ev);
		}

		expect(executions).toBe(0);
		const err = events.find((ev) => ev.type === "error");
		expect(err?.type).toBe("error");
		if (err?.type === "error") expect(err.error).toContain("more than 64 tool calls");
		expect(events.some((ev) => ev.type === "tool_call")).toBe(false);
		expect(events.some((ev) => ev.type === "tool_result")).toBe(false);
		expect(events.some((ev) => ev.type === "done" && ev.outcome === "VERIFIED")).toBe(false);
	});

	it("rejects EOF without a stop reason and never executes buffered tool calls", async () => {
		let executions = 0;
		const events: EngineEvent[] = [];
		for await (const ev of runAgent({
			provider: incompleteToolBatchProvider(),
			systemPrompt: "",
			model: "mock",
			maxTokens: 1024,
			tools: [noopTool],
			executeTool: async () => {
				executions++;
				return { content: "ok" };
			},
			messages: [{ type: "user", content: "call one tool" }],
			maxTurns: 1,
		})) {
			events.push(ev);
		}

		expect(executions).toBe(0);
		const err = events.find((ev) => ev.type === "error");
		expect(err?.type).toBe("error");
		if (err?.type === "error") expect(err.error).toContain("stream ended without a stop reason");
		expect(events.some((ev) => ev.type === "tool_call")).toBe(false);
		expect(events.some((ev) => ev.type === "tool_result")).toBe(false);
	});
});
