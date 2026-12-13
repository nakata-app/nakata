// Proof that a SECOND thinking phase (after the model has emitted real output)
// is suppressed from the UI: the model re-entering reasoning instead of
// answering must not flood the transcript with repeated Thinking rows. The
// first reasoning block still streams; only post-output re-reasoning is dropped.
import { describe, expect, it } from "bun:test";
import { runAgent, type EngineEvent } from "./engine.ts";
import type { CompletionEvent } from "../types/core.ts";
import type { LLMProvider } from "../provider/provider.ts";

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

async function collect(events: CompletionEvent[]): Promise<EngineEvent[]> {
	const out: EngineEvent[] = [];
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
		out.push(ev);
	}
	return out;
}

describe("second thinking phase suppression", () => {
	it("streams the first thinking block, then drops thinking after text output", async () => {
		const events = await collect([
			{ type: "thinking", content: "first reasoning" },
			{ type: "text", content: "the answer" },
			{ type: "thinking", content: "re-reasoning spam" },
			{ type: "done", stopReason: "stop" },
		]);
		const thinking = events.filter((e) => e.type === "thinking");
		expect(thinking.length).toBe(1);
		expect(thinking[0]?.content).toBe("first reasoning");
	});

	it("drops thinking after a tool call too", async () => {
		const events = await collect([
			{ type: "thinking", content: "first reasoning" },
			{ type: "tool_call", toolCall: { id: "t1", name: "Read", input: {} } },
			{ type: "thinking", content: "re-reasoning spam" },
			{ type: "done", stopReason: "stop" },
		]);
		const thinking = events.filter((e) => e.type === "thinking");
		expect(thinking.length).toBe(1);
		expect(thinking[0]?.content).toBe("first reasoning");
	});

	it("keeps a single uninterrupted thinking block intact", async () => {
		const events = await collect([
			{ type: "thinking", content: "part one " },
			{ type: "thinking", content: "part two" },
			{ type: "text", content: "the answer" },
			{ type: "done", stopReason: "stop" },
		]);
		const thinking = events.filter((e) => e.type === "thinking");
		expect(thinking.length).toBe(2);
	});
});
