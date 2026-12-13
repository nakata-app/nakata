import { expect, test } from "bun:test";
import { runAgent } from "./engine.ts";
import type { LLMProvider } from "../provider/provider.ts";

test("a tool completion enters the next provider call as a system message", async () => {
	let calls = 0;
	let seen: Array<{ type: string; content: string }> = [];
	const pending: string[] = [];
	const provider = {
		type: "openai", model: "fixture",
		async *complete(request: { messages: Array<{ type: string; content: string }> }) {
			if (++calls === 1) {
				yield { type: "tool_call", toolCall: { id: "one", name: "Workflow", input: {} } };
				yield { type: "done", stopReason: "tool_calls" };
			} else {
				seen = request.messages;
				yield { type: "text", content: "I received the result." };
				yield { type: "done", stopReason: "stop" };
			}
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["fixture"]; },
	} as LLMProvider;
	for await (const _event of runAgent({
		provider, model: "fixture", systemPrompt: "", maxTokens: 128, maxTurns: 2,
		tools: [{ name: "Workflow", description: "test", parametersJsonSchema: { type: "object" } }],
		messages: [{ type: "user", content: "Run" }],
		executeTool: async () => { pending.push("Workflow finished: diagnosis"); return { content: "queued" }; },
		drainPendingSystemMessages: () => pending.splice(0),
	})) {}
	expect(seen.some((message) => message.type === "system" && message.content === "Workflow finished: diagnosis")).toBe(true);
});
