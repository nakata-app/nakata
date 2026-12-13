import { expect, test } from "bun:test";
import { withFallback } from "./fallback.ts";
import { runQuery } from "./query.ts";
import { HookManager } from "../hooks/manager.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { CompletionEvent } from "../types/core.ts";

function provider(
	type: LLMProvider["type"],
	model: string,
	events: CompletionEvent[],
): LLMProvider {
	return {
		type,
		model,
		async *complete() {
			for (const event of events) yield event;
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return [model]; },
	};
}

test("tool hooks receive the fallback model that produced the call", async () => {
	const payloads: Record<string, unknown>[] = [];
	const hooks = new HookManager({
		settings: {},
		cwd: process.cwd(),
		env: {},
		sessionId: "provenance-test",
		transcriptPath: "",
		plugins: {
			async executeHook(event, _ctx, payload) {
				if (event === "PreToolUse" || event === "PostToolUse")
					payloads.push(payload);
				return [];
			},
		},
	});
	const routed = withFallback([
		provider("deepseek", "primary-model", [
			{ type: "error", error: "429", retryable: true },
		]),
		provider("ollama", "fallback-model", [
			{
				type: "tool_call",
				toolCall: { id: "call-1", name: "Read", input: { path: "x" } },
			},
			{ type: "done", stopReason: "tool_use" },
		]),
	]);

	for await (const _event of runQuery({
		provider: routed,
		model: "primary-model",
		systemPrompt: "",
		maxTokens: 64,
		tools: [],
		executeTool: async () => ({ content: "ok" }),
		messages: [{ type: "user", content: "read x" }],
		hooks,
		maxTurns: 1,
		evolution: { enabled: false },
	})) {
		// Drain the bounded run; assertions are against the hook boundary.
	}

	expect(payloads).toHaveLength(2);
	for (const payload of payloads) {
		expect(payload.model).toBe("fallback-model");
		expect(payload.provider).toBe("ollama");
	}
});
