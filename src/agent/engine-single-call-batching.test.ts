// Proof of the batching checkpoint: a run of single-tool turns re-sends the
// whole transcript every turn (O(N^2) input), so after three such turns the
// engine asks — once per streak — for the next independent calls to be batched
// into a single turn. A run that already batches must never see the nudge.
import { describe, expect, it } from "bun:test";
import { runAgent } from "./engine.ts";
import type { CompletionEvent, CompletionRequest } from "../types/core.ts";
import type { LLMProvider } from "../provider/provider.ts";

const MARKER = "Batching checkpoint";

// Each turn emits `perTurn` tool calls, then a final text answer so the loop
// terminates. Every request the provider receives is captured verbatim.
function scriptedProvider(
	script: number[],
	seen: CompletionRequest["messages"][],
): LLMProvider {
	let turn = 0;
	return {
		type: "openai" as never,
		model: "mock",
		async *complete(request: CompletionRequest): AsyncGenerator<CompletionEvent> {
			// The engine keeps mutating this array, so capture a snapshot or every
			// captured "request" would show the final conversation.
			seen.push(structuredClone(request.messages) as CompletionRequest["messages"]);
			turn++;
			if (turn > script.length) {
				yield { type: "text", content: "done" };
				yield { type: "done", stopReason: "stop" };
				return;
			}
			for (let k = 0; k < script[turn - 1]!; k++) {
				yield {
					type: "tool_call",
					toolCall: { id: `t${turn}-${k}`, name: "Read", input: { path: `x${turn}-${k}` } },
				};
			}
			yield { type: "done", stopReason: "tool_use" };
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

async function run(script: number[]): Promise<string[]> {
	const seen: CompletionRequest["messages"][] = [];
	for await (const _ of runAgent({
		provider: scriptedProvider(script, seen),
		systemPrompt: "sys",
		model: "mock",
		maxTokens: 64,
		tools: [],
		executeTool: async () => ({ content: "ok" }),
		messages: [{ type: "user", content: "go" }],
		maxTurns: script.length + 1,
	})) {
	}
	return seen.map((messages) => JSON.stringify(messages));
}

function nudgeCount(requests: string[]): number {
	return requests.filter((body) => body.includes(MARKER)).length;
}

describe("single-call batching checkpoint", () => {
	it("steers once after three consecutive single-tool turns", async () => {
		const requests = await run([1, 1, 1, 1, 1, 1]);
		// Turn 1-3 build the streak; the nudge lands in the conversation the 4th
		// request receives. Every later request carries it too, so count the
		// requests that first gained it by diffing the marker's first appearance.
		const first = requests.findIndex((body) => body.includes(MARKER));
		expect(first).toBeGreaterThan(-1);
		// Streak started at turn 1, so the marker must appear no earlier than the
		// 4th request (index 3) — the engine must not nag on the first two calls.
		expect(first).toBeGreaterThanOrEqual(3);
		// And it must appear exactly once in the surviving conversation: a nudge
		// per turn would itself burn the budget it is trying to protect.
		const last = requests.at(-1)!;
		expect(last.split(MARKER).length - 1).toBe(1);
	});

	it("never steers when the model batches two calls per turn", async () => {
		const requests = await run([2, 2, 2, 2, 2, 2]);
		expect(nudgeCount(requests)).toBe(0);
	});

	it("caps the nudge at two per run so it cannot eat the steer budget", async () => {
		// Two single-call streaks separated by one batched turn: the second streak
		// re-arms the nudge, the third would exceed the cap and must stay silent.
		const requests = await run([
			1, 1, 1, 1, 2, 1, 1, 1, 1, 2, 1, 1, 1, 1, 1,
		]);
		const last = requests.at(-1)!;
		expect(last.split(MARKER).length - 1).toBe(2);
	});
});
