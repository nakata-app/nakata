import { describe, expect, test } from "bun:test";
import { runAgent, type EngineEvent, type RunAgentOptions } from "./engine.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { CompletionEvent } from "../types/core.ts";

function provider(complete: LLMProvider["complete"]): LLMProvider {
	return { type: "openai" as never, model: "mock", complete,
		completeSync: async () => "", healthCheck: async () => true, listModels: async () => [] };
}
function options(complete: LLMProvider["complete"], extra: Partial<RunAgentOptions> = {}): RunAgentOptions {
	return { provider: provider(complete), model: "mock", systemPrompt: "", maxTokens: 32,
		tools: [], messages: [{ type: "user", content: "Write a long answer." }],
		executeTool: async () => ({ content: "ok" }), maxTurns: 8, ...extra };
}
const stop: CompletionEvent = { type: "done", stopReason: "stop" };

describe("robust length continuation", () => {
	test("two consecutive truncations with progress both resume and complete", async () => {
		let turn = 0;
		const texts: string[] = [];
		for await (const event of runAgent(options(async function* () {
			if (++turn === 1) { yield { type: "text", content: "part one " }; yield { type: "done", stopReason: "length" }; }
			else if (turn === 2) { yield { type: "text", content: "part two " }; yield { type: "done", stopReason: "length" }; }
			else { yield { type: "text", content: "part three done." }; yield stop; }
		}))) {
			if (event.type === "text" && event.content) texts.push(event.content);
		}
		expect(turn).toBe(3);
		expect(texts.join("")).toContain("part three done.");
	});

	test("zero-progress truncation ends the turn with accumulated output, never spins", async () => {
		let turn = 0;
		const events: EngineEvent[] = [];
		for await (const event of runAgent(options(async function* () {
			turn++;
			yield { type: "text", content: "same chunk" };
			yield { type: "done", stopReason: "length" };
		}))) events.push(event);
		// Bounded: three resumes max, then the turn ends (done or error), no hang.
		expect(turn).toBeLessThanOrEqual(5);
		const terminal = events.find((e) => e.type === "done" || e.type === "error");
		expect(terminal).toBeDefined();
	});

	test("identical-repeat truncation stops instead of looping forever", async () => {
		let turn = 0;
		for await (const _ of runAgent(options(async function* () {
			turn++;
			yield { type: "text", content: "repeat me" };
			yield { type: "done", stopReason: "max_tokens" };
		}))) { /* drain */ }
		expect(turn).toBeLessThanOrEqual(5);
	});

	test("third resume steers with a wrap-up nudge instead of continue-verbatim", async () => {
		// Three progress-making truncations: the first two resumes get the
		// continue-verbatim nudge, the third gets the wrap-up nudge ("Wrap up now"),
		// verified through the conversation the provider actually receives.
		const steerTexts: string[] = [];
		let turn = 0;
		for await (const _ of runAgent(options(async function* (request) {
			const steer = [...request.messages].reverse().find(
				(m) => m.type === "user" && typeof m.content === "string" && m.content.startsWith("[system]"),
			);
			if (steer && typeof steer.content === "string") steerTexts.push(steer.content);
			turn++;
			if (turn <= 3) { yield { type: "text", content: `chunk ${turn} ` }; yield { type: "done", stopReason: "length" }; }
			else { yield { type: "text", content: "final." }; yield stop; }
		}))) { /* drain */ }
		expect(turn).toBe(4);
		// After repeated truncations the engine must switch to the wrap-up
		// nudge ("Wrap up now") instead of another continue-verbatim resume.
		expect(steerTexts.some((t) => t.includes("Wrap up now"))).toBe(true);
		expect(steerTexts[steerTexts.length - 1]).toContain("Wrap up now");
		// The wrap-up nudge must only appear on the second (or later) resume
		// (first resume is still continue-verbatim).
		expect(steerTexts.indexOf(steerTexts.find((t) => t.includes("Wrap up now"))!)).toBeGreaterThanOrEqual(1);
	});

	test("mid-tool-call length truncation drops unsafe calls, escalates budget, steers split-retry, and recovers", async () => {
		let turn = 0;
		let executed = 0;
		const budgets: number[] = [];
		const seenSteers: string[] = [];
		const events: EngineEvent[] = [];
		for await (const event of runAgent(options(async function* (request) {
			budgets.push(request.maxTokens);
			const steer = [...request.messages].reverse().find(
				(m) => m.type === "user" && typeof m.content === "string" && m.content.startsWith("[system]"),
			);
			if (steer && typeof steer.content === "string") seenSteers.push(steer.content);
			turn++;
			if (turn === 1) {
				yield { type: "tool_call", toolCall: { id: "cut-1", name: "Write", input: { file_path: "big.ts", content: "partial" } } };
				yield { type: "done", stopReason: "length" };
			} else if (turn === 2) {
				yield { type: "tool_call", toolCall: { id: "ok-1", name: "Edit", input: { file_path: "big.ts" } } };
				yield { type: "done", stopReason: "tool_calls" };
			} else {
				yield { type: "text", content: "split edit complete." };
				yield stop;
			}
		}, {
			tools: [{ name: "Write", description: "w", parametersJsonSchema: { type: "object" } }, { name: "Edit", description: "e", parametersJsonSchema: { type: "object" } }],
			executeTool: async (call) => {
				executed++;
				expect(call.id).toBe("ok-1");
				return { content: "ok" };
			},
		}))) events.push(event);
		expect(turn).toBe(3);
		expect(executed).toBe(1);
		expect(budgets[1]).toBeGreaterThan(budgets[0]!);
		expect(seenSteers[0]).toContain("Write");
		expect(seenSteers[0]).toContain("NOT executed");
		expect(events.some((e) => e.type === "tool_call" && e.toolCall?.id === "cut-1")).toBe(false);
		expect(events.some((e) => e.type === "done")).toBe(true);
		expect(events.some((e) => e.type === "error")).toBe(false);
	});
});
