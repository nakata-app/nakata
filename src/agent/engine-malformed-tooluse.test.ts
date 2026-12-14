// Broken tool_use guard (Claude Code parity audit, 2026-10-31): when a provider
// adapter marks a tool call with argsError (its streamed arguments were not
// parseable JSON), the engine must NOT execute it with empty inputs. It answers
// with a synthetic error tool_result so the model re-issues a valid call, while
// well-formed calls in the same or later turns run untouched.

import { describe, expect, test } from "bun:test";
import { runAgent, type RunAgentOptions } from "./engine.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { CompletionEvent } from "../types/core.ts";

function provider(complete: LLMProvider["complete"]): LLMProvider {
	return {
		type: "openai" as never,
		model: "mock",
		complete,
		completeSync: async () => "",
		healthCheck: async () => true,
		listModels: async () => [],
	};
}

const stop: CompletionEvent = { type: "done", stopReason: "stop" };

// refusal / pause_turn with no output must NOT end the run as a hard failure:
// the engine's bounded empty-stop recovery re-sends the request, recovers when
// the model answers, and terminates with an error (never an infinite loop)
// when the model keeps refusing. Locks the Claude Code parity contract for
// these stop reasons against future recovery-path changes.

describe("incomplete-turn recovery (refusal / pause_turn)", () => {
	for (const stopReason of ["refusal", "pause_turn"]) {
		test(`${stopReason} with no output is re-sent and the run recovers`, async () => {
			let turn = 0;
			const texts: string[] = [];
			const options: RunAgentOptions = {
				provider: provider(async function* () {
					turn++;
					if (turn === 1) {
						yield { type: "done", stopReason };
					} else {
						yield { type: "text", content: "recovered." };
						yield stop;
					}
				}),
				model: "mock",
				systemPrompt: "",
				maxTokens: 32,
				tools: [],
				messages: [{ type: "user", content: "go" }],
				executeTool: async () => ({ content: "x" }),
				maxTurns: 8,
			};
			for await (const event of runAgent(options)) {
				if (event.type === "text" && event.content) texts.push(event.content);
			}
			expect(turn).toBe(2);
			expect(texts.join("")).toContain("recovered.");
		});
	}

	test("repeated refusals are bounded: recovery budget exhausts and the run terminates with the error", async () => {
		let turn = 0;
		let sawError = false;
		const options: RunAgentOptions = {
			provider: provider(async function* () {
				turn++;
				yield { type: "done", stopReason: "refusal" };
			}),
			model: "mock",
			systemPrompt: "",
			maxTokens: 32,
			tools: [],
			messages: [{ type: "user", content: "go" }],
			executeTool: async () => ({ content: "x" }),
			maxTurns: 20,
		};
		for await (const event of runAgent(options)) {
			if (event.type === "error") sawError = true;
		}
		// Bounded by the empty-answer + empty-stop recovery budgets (observed 6
		// provider calls), then terminal. The assertion bounds the budget rather
		// than pinning the exact number, so tuning the budgets doesn't break parity.
		expect(turn).toBeLessThanOrEqual(6);
		expect(sawError).toBe(true);
	});
});

describe("broken tool_use guard", () => {
	test("argsError call is never executed and the model gets a corrective error result", async () => {
		const executed: string[] = [];
		const toolResults: { content: string; isError?: boolean }[] = [];
		let turn = 0;
		const options: RunAgentOptions = {
			provider: provider(async function* () {
				turn++;
				if (turn === 1) {
					yield {
						type: "tool_call",
						toolCall: { id: "tc_bad", name: "edit", input: {}, argsError: "arguments JSON is unparseable: {oops" },
					};
					yield { type: "done", stopReason: "tool_use" };
				} else {
					yield { type: "text", content: "fixed it." };
					yield stop;
				}
			}),
			model: "mock",
			systemPrompt: "",
			maxTokens: 32,
			tools: [],
			messages: [{ type: "user", content: "edit the file" }],
			executeTool: async (call) => { executed.push(call.name); return { content: "ran" }; },
			maxTurns: 8,
		};
		for await (const event of runAgent(options)) {
			if (event.type === "tool_result" && event.toolResult) {
				toolResults.push({ content: event.toolResult.content, isError: event.toolResult.isError });
			}
		}
		// The garbage call must not reach the executor...
		expect(executed).toEqual([]);
		// ...but it must be answered so tool_use/tool_result pairing stays valid.
		expect(toolResults.length).toBe(1);
		expect(toolResults[0]?.isError).toBe(true);
		expect(toolResults[0]?.content).toContain("invalid JSON");
		expect(toolResults[0]?.content).toContain("edit");
		// The turn loop continues so the model sees the error and recovers.
		expect(turn).toBe(2);
	});

	test("well-formed calls are unaffected by the guard", async () => {
		const executed: string[] = [];
		let turn = 0;
		const options: RunAgentOptions = {
			provider: provider(async function* () {
				turn++;
				if (turn === 1) {
					yield { type: "tool_call", toolCall: { id: "tc_ok", name: "read", input: { path: "a.ts" } } };
					yield { type: "done", stopReason: "tool_use" };
				} else {
					yield { type: "text", content: "done." };
					yield stop;
				}
			}),
			model: "mock",
			systemPrompt: "",
			maxTokens: 32,
			tools: [],
			messages: [{ type: "user", content: "read it" }],
			executeTool: async (call) => { executed.push(call.name); return { content: "file" }; },
			maxTurns: 8,
		};
		const texts: string[] = [];
		for await (const event of runAgent(options)) {
			if (event.type === "text" && event.content) texts.push(event.content);
		}
		expect(executed).toEqual(["read"]);
		expect(texts.join("")).toContain("done.");
	});
});
