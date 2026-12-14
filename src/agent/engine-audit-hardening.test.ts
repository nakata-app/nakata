import { describe, expect, test } from "bun:test";
import { runAgent, type EngineEvent, type RunAgentOptions } from "./engine.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { CompletionEvent } from "../types/core.ts";

function provider(complete: LLMProvider["complete"]): LLMProvider {
	return {
		type: "openai" as never,
		model: "fixture",
		complete,
		async completeSync() { return ""; },
		async healthCheck() { return true; },
		async listModels() { return ["fixture"]; },
	};
}

function options(complete: LLMProvider["complete"], extra: Partial<RunAgentOptions> = {}): RunAgentOptions {
	return {
		provider: provider(complete),
		model: "fixture",
		systemPrompt: "",
		maxTokens: 64,
		tools: [],
		messages: [{ type: "user", content: "audit" }],
		executeTool: async () => ({ content: "ok" }),
		maxTurns: 10,
		...extra,
	};
}

async function collect(opts: RunAgentOptions): Promise<EngineEvent[]> {
	const events: EngineEvent[] = [];
	for await (const event of runAgent(opts)) events.push(event);
	return events;
}

describe("engine audit hardening", () => {
	test("repeated truncation is classified as incomplete output, never max-turn exhaustion", async () => {
		let calls = 0;
		const events = await collect(options(async function* (): AsyncGenerator<CompletionEvent> {
			calls++;
			yield { type: "text", content: "same truncated chunk" };
			yield { type: "done", stopReason: "length" };
		}));

		expect(calls).toBe(2);
		const error = events.findLast((event) => event.type === "error");
		expect(error?.type).toBe("error");
		if (error?.type === "error") {
			expect(error.outcome).toBe("INCONCLUSIVE");
			expect(error.error).toContain("truncated");
			expect(error.error).not.toContain("max turns");
		}
		const terminal = events.findLast((event) => event.type === "lifecycle");
		expect(terminal?.type).toBe("lifecycle");
		if (terminal?.type === "lifecycle") {
			expect(terminal.lifecycle?.terminal).toBe(true);
			expect(terminal.lifecycle?.state).toBe("failed");
			expect(terminal.lifecycle?.reason).toBe("output_truncated_no_progress");
		}
	});

	test("a thinking-only truncation consumes the continuation budget instead of failing on the first attempt", async () => {
		let calls = 0;
		const events = await collect(options(async function* (): AsyncGenerator<CompletionEvent> {
			calls++;
			if (calls === 1) {
				// The provider died inside the thinking block: no visible text at all.
				yield { type: "thinking", content: "reasoning..." };
				yield { type: "done", stopReason: "length" };
				return;
			}
			yield { type: "text", content: "recovered answer" };
			yield { type: "done", stopReason: "end_turn" };
		}));

		expect(calls).toBe(2);
		const error = events.findLast((event) => event.type === "error");
		expect(error).toBeUndefined();
		const done = events.findLast((event) => event.type === "done");
		expect(done?.type).toBe("done");
	});

	test("failed tool results are not counted as completion evidence", async () => {
		let call = 0;
		const events = await collect(options(async function* (): AsyncGenerator<CompletionEvent> {
			call++;
			if (call === 1) {
				yield { type: "tool_call", toolCall: { id: "write-1", name: "Write", input: { path: "x" } } };
				yield { type: "done", stopReason: "tool_calls" };
				return;
			}
			yield { type: "text", content: "The requested operation failed; no change was made." };
			yield { type: "done", stopReason: "stop" };
		}, {
			executeTool: async () => ({ content: "permission denied", isError: true }),
		}));

		const result = events.findLast((event) => event.type === "done");
		expect(result?.type).toBe("done");
		if (result?.type === "done") {
			expect(result.completionEvidence?.toolCallCount).toBe(0);
			expect(result.completionEvidence?.evidenceComplete).toBe(false);
		}
		expect(events.some((event) => event.type === "tool_result" && event.toolResult?.isError === true)).toBe(true);
	});

	test("natural success emits terminal completed lifecycle before done", async () => {
		const events = await collect(options(async function* (): AsyncGenerator<CompletionEvent> {
			yield { type: "text", content: "Audit complete." };
			yield { type: "done", stopReason: "stop" };
		}));

		const doneIndex = events.findIndex((event) => event.type === "done");
		expect(doneIndex).toBeGreaterThan(-1);
		const completedIndex = events.findIndex(
			(event) => event.type === "lifecycle" && event.lifecycle?.state === "completed" && event.lifecycle?.terminal === true,
		);
		expect(completedIndex).toBeGreaterThan(-1);
		expect(completedIndex).toBeLessThan(doneIndex);
	});
	test("missing final answer recovery survives zero heuristic steering budget", async () => {
		const previous = process.env.SVELKA_STEER_BUDGET;
		process.env.SVELKA_STEER_BUDGET = "0";
		let call = 0;
		try {
			const events = await collect(options(async function* (): AsyncGenerator<CompletionEvent> {
				call++;
				if (call === 1) {
					yield { type: "thinking", content: "I should summarize the completed work." };
					yield { type: "done", stopReason: "stop" };
					return;
				}
				yield { type: "text", content: "Completed the requested work." };
				yield { type: "done", stopReason: "stop" };
			}));
			expect(call).toBe(2);
			expect(events.some((event) => event.type === "done")).toBe(true);
			expect(events.some((event) => event.type === "error" && /no final answer/i.test(event.error ?? ""))).toBe(false);
		} finally {
			if (previous === undefined) delete process.env.SVELKA_STEER_BUDGET;
			else process.env.SVELKA_STEER_BUDGET = previous;
		}
	});

	test("completion gate cannot mark a tool-only turn completed without a visible final answer", async () => {
		let call = 0;
		const events = await collect(options(async function* (): AsyncGenerator<CompletionEvent> {
			call++;
			if (call === 1) {
				yield { type: "tool_call", toolCall: { id: "read-1", name: "Read", input: { path: "x" } } };
				yield { type: "done", stopReason: "tool_calls" };
				return;
			}
			yield { type: "done", stopReason: "stop" };
		}, {
			completionGate: {
				maxCorrectiveRetries: 0,
				async evaluate() {
					return {
						action: "complete" as const, outcome: "VERIFIED" as const, evidence: "tool succeeded",
						completionEvidence: { evidenceComplete: true, expectedMutation: false, mutations: [], tests: [], userInputRequired: false, toolCallCount: 1, stopReason: "stop" },
					};
				},
			},
		}));

		expect(events.some((event) => event.type === "lifecycle" && event.lifecycle?.state === "completed")).toBe(false);
		expect(events.some((event) => event.type === "done" && event.outcome === "VERIFIED")).toBe(false);
		expect(events.findLast((event) => event.type === "error")?.outcome).toBe("INCONCLUSIVE");
		const terminal = events.findLast((event) => event.type === "lifecycle");
		expect(terminal?.type).toBe("lifecycle");
		if (terminal?.type === "lifecycle") expect(terminal.lifecycle?.reason).toBe("incomplete_answer");
	});

	test("after the heuristic empty-answer budget is spent, a forced tool-free attempt can still rescue the turn", async () => {
		let call = 0;
		let toolsOnLastCall: unknown[] | undefined;
		const events = await collect(options(async function* (request): AsyncGenerator<CompletionEvent> {
			call++;
			toolsOnLastCall = request.tools;
			if (call <= 3) {
				// Keeps returning empty text with its full tool schema still
				// offered, exhausting the heuristic STEER_MISSING_ANSWER budget.
				yield { type: "done", stopReason: "stop" };
				return;
			}
			// Only once tools are stripped does it produce a final answer.
			yield { type: "text", content: "Done." };
			yield { type: "done", stopReason: "stop" };
		}, { tools: [{ name: "Read", description: "", parametersJsonSchema: { type: "object" } }] }));

		expect(toolsOnLastCall).toEqual([]);
		expect(events.some((event) => event.type === "error")).toBe(false);
		const result = events.findLast((event) => event.type === "done");
		expect(result?.type).toBe("done");
	});

	test("empty normal stops get bounded provider resamples before failing closed", async () => {
		let call = 0;
		const events = await collect(options(async function* (): AsyncGenerator<CompletionEvent> {
			call++;
			yield { type: "done", stopReason: "stop" };
		}, { tools: [{ name: "Read", description: "", parametersJsonSchema: { type: "object" } }] }));

		// 2 heuristic nudges + 1 first tool-free attempt + 2 provider-level
		// tool-free resamples, then the sixth empty response fails closed.
		expect(call).toBe(6);
		const recoveries = events.filter(
			(event) => event.type === "lifecycle" && event.lifecycle?.reason === "provider_empty_stop",
		);
		expect(recoveries).toHaveLength(2);
		const error = events.findLast((event) => event.type === "error");
		expect(error?.type).toBe("error");
		if (error?.type === "error") expect(error.outcome).toBe("INCONCLUSIVE");
		const terminal = events.findLast((event) => event.type === "lifecycle");
		if (terminal?.type === "lifecycle") expect(terminal.lifecycle?.reason).toBe("incomplete_answer");
	});

	test("a second empty-stop provider resample can recover without replaying tools", async () => {
		let call = 0;
		const toolsByCall: unknown[] = [];
		const events = await collect(options(async function* (request): AsyncGenerator<CompletionEvent> {
			call++;
			toolsByCall.push(request.tools);
			if (call <= 5) {
				yield { type: "done", stopReason: "stop" };
				return;
			}
			yield { type: "text", content: "Recovered final answer." };
			yield { type: "done", stopReason: "stop" };
		}, { tools: [{ name: "Read", description: "", parametersJsonSchema: { type: "object" } }] }));

		expect(call).toBe(6);
		expect(toolsByCall.slice(3)).toEqual([[], [], []]);
		expect(events.filter(
			(event) => event.type === "lifecycle" && event.lifecycle?.reason === "provider_empty_stop",
		)).toHaveLength(2);
		expect(events.some((event) => event.type === "error")).toBe(false);
		expect(events.some(
			(event) => event.type === "text" && event.content === "Recovered final answer.",
		)).toBe(true);
	});

});

describe("output budget escalation", () => {
	test("empty length truncation doubles maxTokens instead of resending the same budget", async () => {
		const budgets: number[] = [];
		const events = await collect(options(async function* (request): AsyncGenerator<CompletionEvent> {
			budgets.push(request.maxTokens ?? -1);
			if (budgets.length === 1) {
				// Whole allowance spent in the thinking channel: no visible text.
				yield { type: "thinking", content: "reasoning..." };
				yield { type: "done", stopReason: "length" };
				return;
			}
			yield { type: "text", content: "answer after escalation" };
			yield { type: "done", stopReason: "stop" };
		}));

		expect(budgets).toEqual([64, 128]);
		expect(events.some((event) => event.type === "error")).toBe(false);
		expect(events.some((event) => event.type === "text" && event.content === "answer after escalation")).toBe(true);
	});

	test("escalation is bounded by MAX_ESCALATED_OUTPUT_TOKENS and never loops unbounded", async () => {
		const budgets: number[] = [];
		const events = await collect(options(async function* (request): AsyncGenerator<CompletionEvent> {
			budgets.push(request.maxTokens ?? -1);
			// Always truncate with nothing usable: the worst case for the guard.
			yield { type: "thinking", content: `reasoning ${budgets.length}` };
			yield { type: "done", stopReason: "length" };
		}, { maxTokens: 40_000 }));

		expect(budgets[0]).toBe(40_000);
		expect(budgets[1]).toBe(65_536);
		expect(budgets.every((value) => value <= 65_536)).toBe(true);
		// Escalations stop at two, so a single turn cannot fan out past a small bound.
		expect(budgets.length).toBeLessThanOrEqual(6);
		expect(events.some((event) => event.type === "error")).toBe(true);
	});

	test("salvaged text on length truncation does not escalate the budget", async () => {
		const budgets: number[] = [];
		await collect(options(async function* (request): AsyncGenerator<CompletionEvent> {
			budgets.push(request.maxTokens ?? -1);
			if (budgets.length === 1) {
				yield { type: "text", content: "partial answer" };
				yield { type: "done", stopReason: "length" };
				return;
			}
			yield { type: "text", content: "finished sentence." };
			yield { type: "done", stopReason: "stop" };
		}));

		expect(budgets).toEqual([64, 64]);
	});
});
