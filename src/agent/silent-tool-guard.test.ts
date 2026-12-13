// Proof of the engine-level silent-tool guard: when the model calls tools
// across consecutive turns without emitting ANY assistant text, runAgent
// mechanically injects ONE corrective steering message (enforcing the prompt's
// think_then_act / phased_execution contract) instead of leaving the user with
// a wordless stack of tool cards. A model that DOES narrate is never nudged.
//
// The nudge is MODEL-FACING ONLY: it is pushed into the conversation the next
// complete() call receives, never emitted as a user-visible transcript event.
// So the test observes it in the messages the provider is handed, not in the
// engine's event stream.
import { describe, expect, it } from "bun:test";
import { runAgent } from "./engine.ts";
import type { CompletionEvent, CompletionRequest } from "../types/core.ts";
import type { LLMProvider } from "../provider/provider.ts";

const NUDGE_MARKER = "State progress in ONE short sentence";

// Provider that scripts narration vs. silence per turn AND records the messages
// it is handed on each call, so the test can assert whether the nudge was
// injected into the model-facing conversation.
function scriptedProvider(
	script: Array<{ text?: string; tool?: boolean }>,
	seenMessages: CompletionRequest["messages"][],
): LLMProvider {
	let turn = 0;
	return {
		type: "openai" as never,
		model: "mock",
		async *complete(request: CompletionRequest): AsyncGenerator<CompletionEvent> {
			seenMessages.push(request.messages);
			const step = script[Math.min(turn, script.length - 1)]!;
			turn++;
			if (step.text) yield { type: "text", content: step.text };
			if (step.tool) {
				yield { type: "tool_call", toolCall: { id: `t${turn}`, name: "Read", input: { path: "x" } } };
				yield { type: "done", stopReason: "tool_use" };
			} else {
				yield { type: "done", stopReason: "stop" };
			}
		},
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["mock"]; },
	};
}

// Runs the agent and returns how many complete() calls received the nudge in
// their message list (i.e. how many times the guard fired, observably).
async function runAndCountNudges(
	script: Array<{ text?: string; tool?: boolean }>,
	maxTurns: number,
): Promise<number> {
	const seenMessages: CompletionRequest["messages"][] = [];
	for await (const _ev of runAgent({
		provider: scriptedProvider(script, seenMessages),
		systemPrompt: "",
		model: "mock",
		maxTokens: 1024,
		tools: [],
		executeTool: async () => ({ content: "ok" }),
		messages: [{ type: "user", content: "go" }],
		maxTurns,
	})) {
		// drain
	}
	// Count DISTINCT calls whose message list newly contained the nudge. Since
	// the nudge persists in the conversation once pushed, count the first call
	// that carries it forward: dedupe by whether the previous call already had it.
	let nudgeCalls = 0;
	let prevHad = false;
	for (const msgs of seenMessages) {
		const has = msgs.some(
			(m) => typeof m.content === "string" && m.content.includes(NUDGE_MARKER),
		);
		if (has && !prevHad) nudgeCalls++;
		prevHad = has;
	}
	return nudgeCalls;
}

describe("engine silent-tool guard", () => {
	it("nudges after consecutive silent tool turns", async () => {
		// turns 0,1: tool call, no text (silent) -> streak hits threshold (2).
		// turn 2: done, ends the run.
		expect(await runAndCountNudges([{ tool: true }, { tool: true }, {}], 5)).toBeGreaterThan(0);
	});

	it("does not nudge when the model narrates before each tool", async () => {
		expect(
			await runAndCountNudges(
				[{ text: "Reading the file.", tool: true }, { text: "Now the next one.", tool: true }, { text: "Done." }],
				5,
			),
		).toBe(0);
	});

	it("a single silent tool turn is tolerated (no nudge)", async () => {
		// One silent tool turn, then a narrated done: streak never reaches 2.
		expect(await runAndCountNudges([{ tool: true }, { text: "Here is what I found." }], 5)).toBe(0);
	});

	it("nudges at most once per run", async () => {
		expect(await runAndCountNudges([{ tool: true }, { tool: true }, { tool: true }, { tool: true }, {}], 8)).toBe(1);
	});

	it("the nudge never surfaces as a user-visible transcript event", async () => {
		const events: string[] = [];
		const seen: CompletionRequest["messages"][] = [];
		for await (const ev of runAgent({
			provider: scriptedProvider([{ tool: true }, { tool: true }, {}], seen),
			systemPrompt: "",
			model: "mock",
			maxTokens: 1024,
			tools: [],
			executeTool: async () => ({ content: "ok" }),
			messages: [{ type: "user", content: "go" }],
			maxTurns: 5,
		})) {
			if (ev.type === "steered" && typeof ev.content === "string") events.push(ev.content);
		}
		// No steered/user-visible event may carry the nudge text.
		expect(events.some((c) => c.includes(NUDGE_MARKER) || c.includes("silent-tool nudge"))).toBe(false);
	});
});
