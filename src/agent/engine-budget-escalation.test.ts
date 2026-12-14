import { describe, expect, test } from "bun:test";
import { runAgent, type RunAgentOptions } from "./engine.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { CompletionEvent } from "../types/core.ts";

function provider(complete: LLMProvider["complete"]): LLMProvider {
	return { type: "openai" as never, model: "mock", complete,
		completeSync: async () => "", healthCheck: async () => true, listModels: async () => [] };
}
function options(complete: LLMProvider["complete"], extra: Partial<RunAgentOptions> = {}): RunAgentOptions {
	return { provider: provider(complete), model: "mock", systemPrompt: "", maxTokens: 32,
		tools: [], messages: [{ type: "user", content: "Research this thoroughly." }],
		executeTool: async () => ({ content: "ok" }), maxTurns: 8, ...extra };
}
const stop: CompletionEvent = { type: "done", stopReason: "stop" };

// A reasoning model that spends its ENTIRE completion budget on the thinking
// channel stops with stopReason=length and content="". That is an exhausted
// budget, not an empty answer: re-sending the same request reproduces the same
// truncation, so the engine must grow the allowance before it retries.
describe("reasoning-only output-budget truncation", () => {
	test("escalates the output budget instead of re-sending the identical request", async () => {
		const budgets: number[] = [];
		let turn = 0;
		const texts: string[] = [];
		for await (const event of runAgent(options(async function* (req) {
			budgets.push(req.maxTokens);
			turn++;
			if (turn === 1) {
				yield { type: "thinking", content: "deliberating at length" };
				yield { type: "done", stopReason: "length" };
			} else {
				yield { type: "text", content: "final answer." };
				yield stop;
			}
		}))) {
			if (event.type === "text" && event.content) texts.push(event.content);
		}
		expect(turn).toBe(2);
		expect(budgets[1]).toBeGreaterThan(budgets[0]);
		expect(texts.join("")).toContain("final answer.");
	});

	test("escalation is bounded and the turn still terminates", async () => {
		const budgets: number[] = [];
		const events: unknown[] = [];
		for await (const event of runAgent(options(async function* (req) {
			budgets.push(req.maxTokens);
			yield { type: "thinking", content: "deliberating forever" };
			yield { type: "done", stopReason: "max_tokens" };
		}))) events.push(event);
		// Doubling stops at the cap; the turn ends instead of spinning unpaid retries.
		expect(budgets.length).toBeLessThanOrEqual(6);
		expect(Math.max(...budgets)).toBeLessThanOrEqual(65_536);
	});
});
