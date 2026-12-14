// Retained reasoning: the LEAD reasoning (thinking emitted BEFORE any visible
// output) must be preserved on the assistant message so a reasoning wire
// (DeepSeek thinking mode) can round-trip it on the next request. Post-output
// re-reasoning must NOT be preserved. Empty on output-first turns.
import { describe, expect, it } from "bun:test";
import { runAgent, type EngineEvent } from "./engine.ts";
import type { CompletionEvent } from "../types/core.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { ConversationMessage } from "../types/core.ts";

function phasedProvider(events: CompletionEvent[]): LLMProvider {
	return {
		type: "openai" as never,
		model: "mock",
		async *complete(): AsyncGenerator<CompletionEvent> {
			for (const ev of events) yield ev;
		},
		async completeSync() {
			return "";
		},
		async healthCheck() {
			return true;
		},
		async listModels() {
			return ["mock"];
		},
	};
}

async function finalMessages(events: CompletionEvent[]): Promise<ConversationMessage[] | undefined> {
	let last: EngineEvent | undefined;
	for await (const ev of runAgent({
		provider: phasedProvider(events),
		systemPrompt: "",
		model: "mock",
		maxTokens: 1024,
		tools: [],
		executeTool: async () => ({ content: "ok" }),
		messages: [{ type: "user", content: "do something" }],
		maxTurns: 1,
	})) {
		// A turn that issued a tool call hits the maxTurns cap and terminates
		// with an `error` event; text-only turns terminate with `done`. Both
		// carry the preserved conversation, so collect from either.
		if ((ev.type === "done" || ev.type === "error") && ev.messages) last = ev;
	}
	return last?.messages;
}

function lastAssistant(
	msgs: ConversationMessage[] | undefined,
): Extract<ConversationMessage, { type: "assistant" }> | undefined {
	if (!msgs) return undefined;
	for (let i = msgs.length - 1; i >= 0; i--) {
		const m = msgs[i];
		if (m?.type === "assistant") return m;
	}
	return undefined;
}

describe("retained reasoning (lead thinking preservation)", () => {
	it("preserves pre-output reasoning on the assistant message", async () => {
		const msgs = await finalMessages([
			{ type: "thinking", content: "lead chain of thought " },
			{ type: "thinking", content: "continuing" },
			{ type: "text", content: "the answer" },
			{ type: "done", stopReason: "stop" },
		]);
		const asst = lastAssistant(msgs);
		expect(asst?.content).toBe("the answer");
		expect(asst?.thinking).toBe("lead chain of thought continuing");
	});

	it("does NOT preserve post-output re-reasoning", async () => {
		const msgs = await finalMessages([
			{ type: "text", content: "answer first" },
			{ type: "thinking", content: "re-reasoning spam" },
			{ type: "done", stopReason: "stop" },
		]);
		const asst = lastAssistant(msgs);
		expect(asst?.content).toBe("answer first");
		expect(asst?.thinking).toBeUndefined();
	});

	it("preserves lead reasoning before a tool call too", async () => {
		const msgs = await finalMessages([
			{ type: "thinking", content: "plan the tool use" },
			{ type: "tool_call", toolCall: { id: "t1", name: "Read", input: {} } },
			{ type: "done", stopReason: "stop" },
		]);
		const asst = lastAssistant(msgs);
		expect(asst?.toolCalls?.length).toBe(1);
		expect(asst?.thinking).toBe("plan the tool use");
	});

	it("keeps thinking empty on a pure tool-first turn", async () => {
		const msgs = await finalMessages([
			{ type: "tool_call", toolCall: { id: "t1", name: "Read", input: {} } },
			{ type: "done", stopReason: "stop" },
		]);
		const asst = lastAssistant(msgs);
		expect(asst?.thinking).toBeUndefined();
	});
});
