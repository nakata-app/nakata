// Retained reasoning wire round-trip: toOpenAIMessages must attach a prior
// assistant's `thinking` as `reasoning_content` ONLY for wire families whose
// API documents the round-trip (deepseek/qwen thinking mode), and must leave
// every other model's assistant messages byte-for-byte unchanged.
import { describe, expect, test } from "bun:test";
import { toOpenAIMessages } from "./openai.ts";
import type { ConversationMessage } from "../types/core.ts";

type Wire = Record<string, unknown>;
const wire = (m: unknown): Wire => m as Wire;

const asstMsg: ConversationMessage = {
	type: "assistant",
	content: "the answer",
	thinking: "lead reasoning",
};

describe("toOpenAIMessages retained reasoning round-trip", () => {
	test("deepseek models round-trip assistant thinking as reasoning_content", () => {
		const out = toOpenAIMessages([asstMsg], "deepseek-v4-flash");
		const w = wire(out[0]);
		expect(w.role).toBe("assistant");
		expect(w.content).toBe("the answer");
		expect(w.reasoning_content).toBe("lead reasoning");
	});

	test("qwen models round-trip reasoning_content too", () => {
		const out = toOpenAIMessages([asstMsg], "openrouter/qwen/qwen-3-coder");
		expect(wire(out[0]).reasoning_content).toBe("lead reasoning");
	});

	test("gpt-5.6 / o-series stay byte-for-byte unchanged (stateless per OpenAI docs)", () => {
		for (const model of ["gpt-5.6-tera", "o3-mini", "openai/gpt-6-astra"]) {
			const out = toOpenAIMessages([asstMsg], model);
			expect(out[0]).toEqual({
				role: "assistant",
				content: "the answer",
				tool_calls: undefined,
			});
		}
	});

	test("glm / kimi / minimax / unknown models never receive the field", () => {
		for (const model of ["glm-5.3", "kimi-k3", "minimax-text-01", "gemini-3.7-flash", undefined]) {
			const out = toOpenAIMessages([asstMsg], model);
			const w = wire(out[0]);
			expect(w.reasoning_content).toBeUndefined();
			expect(w.content).toBe("the answer");
		}
	});

	test("assistant without thinking stays unchanged on deepseek too", () => {
		const out = toOpenAIMessages(
			[{ type: "assistant", content: "plain" }],
			"deepseek-v4-flash",
		);
		expect(out[0]).toEqual({ role: "assistant", content: "plain", tool_calls: undefined });
	});

	test("namespaced and ':'-suffixed routing ids still round-trip (modelTail matching)", () => {
		for (const model of [
			"ollama/deepseek-v4-flash:0731",
			"ollama/deepseek-v4-flash",
			"deepseek/deepseek-chat",
			"openrouter/qwen/qwen-3-coder-plus",
		]) {
			const out = toOpenAIMessages([asstMsg], model);
			expect(wire(out[0]).reasoning_content).toBe("lead reasoning");
		}
	});
});
