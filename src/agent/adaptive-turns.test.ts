import { describe, expect, test } from "bun:test";
import { type EngineEvent, runAgent } from "./engine.ts";
import type { LLMProvider } from "../provider/provider.ts";

function createMockProvider(turnGenerators: (() => EngineEvent[])[]): {
	provider: LLMProvider;
	calls: () => number;
} {
	let count = 0;
	return {
		calls: () => count,
		provider: {
			type: "openai",
			model: "mock-model",
			async *complete() {
				const generator = turnGenerators[Math.min(count, turnGenerators.length - 1)];
				count++;
				const events = generator ? generator() : [];
				for (const event of events) yield event as never;
			},
			async completeSync() {
				return "ok";
			},
			async healthCheck() {
				return true;
			},
			async listModels() {
				return ["mock-model"];
			},
		},
	};
}

describe("Adaptive Turn Budget Policy (HARNESS_VALUE_PLAN)", () => {
	test("defaults to stopping at maxTurns when adaptiveTurns is disabled", async () => {
		let fileIndex = 0;
		const mock = createMockProvider([
			() => [
				{ type: "tool_call", toolCall: { id: `c-${fileIndex++}`, name: "Read", input: { path: `f-${fileIndex}.ts` } } },
				{ type: "done", stopReason: "tool_calls" },
			],
		]);

		const events: EngineEvent[] = [];
		for await (const event of runAgent({
			provider: mock.provider,
			systemPrompt: "fixture",
			model: "mock-model",
			maxTokens: 10,
			maxTurns: 3,
			tools: [{ name: "Read", description: "read file", parametersJsonSchema: {} }],
			executeTool: async () => ({ content: `file contents ${fileIndex}` }),
			messages: [{ type: "user", content: "Do work" }],
		})) {
			events.push(event);
		}

		expect(mock.calls()).toBe(3);
		const err = events.find((e) => e.type === "error");
		expect(err).toBeDefined();
		if (err && err.type === "error") {
			expect(err.error).toContain("max turns (3) exceeded");
		}
	});

	test("extends turn budget when agent is making non-stalled productive progress", async () => {
		let fileIndex = 0;
		const mock = createMockProvider([
			() => [
				{ type: "tool_call", toolCall: { id: `c-${fileIndex++}`, name: "Read", input: { path: `f-${fileIndex}.ts` } } },
				{ type: "done", stopReason: "tool_calls" },
			],
		]);

		const events: EngineEvent[] = [];
		for await (const event of runAgent({
			provider: mock.provider,
			systemPrompt: "fixture",
			model: "mock-model",
			maxTokens: 10,
			maxTurns: 3,
			adaptiveTurns: true,
			adaptiveMaxTurns: 5,
			tools: [{ name: "Read", description: "read file", parametersJsonSchema: {} }],
			executeTool: async () => ({ content: `file contents ${fileIndex}` }),
			messages: [{ type: "user", content: "Do work" }],
		})) {
			events.push(event);
		}

		// Initial was 3, extended up to adaptiveMaxTurns (5)
		expect(mock.calls()).toBe(5);
		const err = events.find((e) => e.type === "error");
		expect(err).toBeDefined();
		if (err && err.type === "error") {
			expect(err.error).toContain("max turns (5) exceeded");
		}

		const steerEvents = events.filter(
			(e) => e.type === "lifecycle" && e.lifecycle?.state === "continuing" && e.lifecycle.reason?.includes("adaptive_turns_extended"),
		);
		expect(steerEvents.length).toBeGreaterThanOrEqual(1);
	});

	test("does NOT extend turns when the agent is repeating identical unproductive operations (stalled)", async () => {
		// Exactly identical tool call and result -> semantic stall
		const mock = createMockProvider([
			() => [
				{ type: "tool_call", toolCall: { id: "same-id", name: "Read", input: { path: "same.ts" } } },
				{ type: "done", stopReason: "tool_calls" },
			],
		]);

		const events: EngineEvent[] = [];
		for await (const event of runAgent({
			provider: mock.provider,
			systemPrompt: "fixture",
			model: "mock-model",
			maxTokens: 10,
			maxTurns: 3,
			adaptiveTurns: true,
			adaptiveMaxTurns: 6,
			tools: [{ name: "Read", description: "read file", parametersJsonSchema: {} }],
			executeTool: async () => ({ content: "same constant output" }),
			messages: [{ type: "user", content: "Do work" }],
		})) {
			events.push(event);
		}

		// Must stop at 3 because evidenceDigest/intentDigest is unchanged -> no forward progress
		expect(mock.calls()).toBe(3);
		const err = events.find((e) => e.type === "error");
		expect(err).toBeDefined();
		if (err && err.type === "error") {
			expect(err.error).toContain("max turns (3) exceeded");
		}
	});
});
