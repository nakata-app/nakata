// End-to-end (provider → engine → reducer) proof that a big Edit's argument
// stream drives a live "writing N chars" marker and no longer looks frozen.
// A mock provider replays: two tool_progress pings (args growing), then the
// sealed tool_call, then done. The engine must forward tool_progress, and the
// reducer must surface pendingTool during the write and clear it on seal.
import { describe, expect, it } from "bun:test";
import { runAgent, type EngineEvent } from "./engine.ts";
import { applyEngineEvent } from "../tui2/shared/reducer.ts";
import type { DisplayMessage } from "../tui2/shared/types.ts";
import type { CompletionEvent } from "../types/core.ts";
import type { LLMProvider } from "../provider/provider.ts";

// Mock provider: first turn streams a large Edit (progress → sealed call);
// second turn (after the tool result) just says done, ending the loop.
function makeProvider(): LLMProvider {
	let turn = 0;
	return {
		type: "openai" as never,
		model: "mock",
		async *complete(): AsyncGenerator<CompletionEvent> {
			turn++;
			if (turn === 1) {
				yield {
					type: "tool_progress",
					toolProgress: { name: "Edit", chars: 512, index: 0 },
				};
				yield {
					type: "tool_progress",
					toolProgress: { name: "Edit", chars: 4096, index: 0 },
				};
				yield {
					type: "tool_call",
					toolCall: {
						id: "t1",
						name: "Edit",
						input: { path: "App.tsx", edits: [] },
					},
				};
				yield { type: "done", stopReason: "tool_calls" };
			} else {
				yield { type: "text", content: "Edited App.tsx." };
				yield { type: "done", stopReason: "stop" };
			}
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

describe("tool_progress end-to-end (provider → engine → reducer)", () => {
	it("forwards tool_progress and shows then clears the live write marker", async () => {
		const events: EngineEvent[] = [];
		for await (const ev of runAgent({
			provider: makeProvider(),
			systemPrompt: "",
			model: "mock",
			maxTokens: 1024,
			tools: [],
			executeTool: async () => ({ content: "ok" }),
			messages: [{ type: "user", content: "edit the file" }],
			maxTurns: 3,
		})) {
			events.push(ev);
		}

		// The engine actually emitted the growth pings.
		const progress = events.filter((e) => e.type === "tool_progress");
		expect(progress.length).toBe(2);
		expect(progress.at(-1)?.toolProgress?.chars).toBe(4096);

		// Replay through the reducer up to the sealed tool_call: the write marker
		// must have appeared while args streamed...
		let msgs: DisplayMessage[] = [];
		let sawPending = false;
		for (const ev of events) {
			msgs = applyEngineEvent(msgs, ev);
			const last = msgs.at(-1);
			if (last?.kind === "assistant" && last.pendingTool) sawPending = true;
			if (ev.type === "tool_call") break;
		}
		expect(sawPending).toBe(true);

		// ...and after the seal the marker is gone, replaced by a standalone tool card.
		const afterSeal = msgs.at(-1);
		expect(afterSeal?.kind).toBe("tool");
		if (afterSeal?.kind === "tool") {
			expect(afterSeal.name).toBe("Edit");
			expect(afterSeal.status).toBe("running");
		}
		// The pending write marker is gone (no live assistant carries it anymore).
		expect(msgs.some((m) => m.kind === "assistant" && m.pendingTool)).toBe(
			false,
		);
	});
});
