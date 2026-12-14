import { describe, expect, test } from "bun:test";
import type { LLMProvider } from "../provider/provider.ts";
import type { CompletionEvent, ConversationMessage, ToolCall } from "../types/core.ts";
import { canonicalJson, detectToolLoopCycle, turnToolSignature } from "./doom-loop.ts";
import { runAgent, type EngineEvent, type RunAgentOptions } from "./engine.ts";

type ToolSpec = { name: string; input: Record<string, unknown> };
type Scenario = {
	maxTurns: number;
	call: (providerTurn: number) => ToolSpec | null;
	output?: (executedTool: number, call: ToolCall) => string;
};

async function simulate(scenario: Scenario) {
	let providerTurns = 0;
	let executedTools = 0;
	const provider: LLMProvider = {
		type: "openai" as never,
		model: "mock",
		async *complete(): AsyncGenerator<CompletionEvent> {
			const index = ++providerTurns;
			const spec = scenario.call(index);
			if (!spec) {
				yield { type: "text", content: "Finished with findings." };
				yield { type: "done", stopReason: "stop" };
				return;
			}
			// Narration avoids unrelated silent-tool steering in these fixtures.
			yield { type: "text", content: `Checking turn ${index}.` };
			yield { type: "tool_call", toolCall: { id: `call-${index}`, name: spec.name, input: spec.input } };
			yield { type: "done", stopReason: "tool_calls" };
		},
		completeSync: async () => "",
		healthCheck: async () => true,
		listModels: async () => [],
	};
	const opts: RunAgentOptions = {
		provider, model: "mock", systemPrompt: "", maxTokens: 128,
		tools: [], maxTurns: scenario.maxTurns,
		messages: [{ type: "user", content: "Investigate and finish." }],
		executeTool: async (call) => {
			executedTools++;
			return { content: scenario.output?.(executedTools, call) ?? "unchanged result" };
		},
	};
	const events: EngineEvent[] = [];
	for await (const event of runAgent(opts)) events.push(event);
	const terminal = events.findLast((event) => event.type === "done" || event.type === "error");
	return { providerTurns, executedTools, events, terminal, messages: terminal?.messages ?? [] };
}

function toolResults(events: EngineEvent[]): Array<{ turn: number; content: string }> {
	return events.filter((event) => event.type === "tool_result" && event.toolResult)
		.map((event) => ({
			turn: Number(event.toolResult!.toolCallId.replace("call-", "")),
			content: event.toolResult!.content,
		}));
}

function wasSteered(messages: ConversationMessage[], fragment: string): boolean {
	return messages.some((message) => message.type === "user" && message.content.includes(fragment));
}

const permuted = (turn: number): ToolSpec => turn % 2 === 1
	? { name: "Read", input: { path: "a.ts", opts: { start: 1, end: 50 } } }
	: { name: "Read", input: { opts: { end: 50, start: 1 }, path: "a.ts" } };
const period2 = (turn: number): ToolSpec => turn % 2 === 1
	? { name: "Read", input: { path: "a.ts" } }
	: { name: "Bash", input: { command: "bun test" } };
const period3 = (turn: number): ToolSpec => {
	const sequence: ToolSpec[] = [
		{ name: "Grep", input: { q: "failure" } },
		{ name: "Read", input: { path: "a.ts" } },
		{ name: "Bash", input: { command: "bun test" } },
	];
	return sequence[(turn - 1) % 3]!;
};

describe("GEN-022 tool-loop efficiency", () => {
	test("canonical signatures sort nested keys, preserve arrays/undefined and circular fallback", () => {
		const a = turnToolSignature([{ id: "1", ...permuted(1) }]);
		const b = turnToolSignature([{ id: "2", ...permuted(2) }]);
		expect(a.turnSignature).toBe(b.turnSignature);
		expect(a.turnSignature).toBe('Read:{"opts":{"end":50,"start":1},"path":"a.ts"}');
		expect(canonicalJson({ arr: [{ z: 1, a: 2 }, undefined], omit: undefined }))
			.toBe('{"arr":[{"a":2,"z":1},null]}');
		const shared = { z: 2, a: 1 };
		expect(canonicalJson({ first: shared, second: shared })).toBe('{"first":{"a":1,"z":2},"second":{"a":1,"z":2}}');
		const circular: Record<string, unknown> = { b: 2, a: 1 };
		circular.self = circular;
		expect(turnToolSignature([{ id: "3", name: "Read", input: circular }]).turnSignature)
			.toBe("Read:[unserializable:a,b,self]");
		expect(turnToolSignature([{ id: "4", name: "Ls", input: {} }]).turnSignature).toBe("Ls:{}");
	});

	test("pure helper detects smallest repeated tail cycle, rejects malformed histories", () => {
		expect(detectToolLoopCycle(["A", "A", "A"])).toEqual({ period: 1, cycles: 3 });
		expect(detectToolLoopCycle(["A", "B", "A", "B", "A", "B"])).toEqual({ period: 2, cycles: 3 });
		expect(detectToolLoopCycle(["A", "B", "C", "A", "B", "C", "A", "B", "C"]))
			.toEqual({ period: 3, cycles: 3 });
		expect(detectToolLoopCycle(["A", "A", "A", "A", "A", "A"])).toEqual({ period: 1, cycles: 3 });
		expect(detectToolLoopCycle(["A", "B", "A", "C", "A", "B"])).toBeNull();
		expect(detectToolLoopCycle([], 3)).toBeNull();
		expect(detectToolLoopCycle(["A", "A"], 1)).toBeNull();
		expect(detectToolLoopCycle(["A", "A"], 0)).toBeNull();
	});

	test("key-permuted Read loops steer at 3 and stop by 6 (>=70% turn savings)", async () => {
		const result = await simulate({ maxTurns: 20, call: permuted });
		const skipped = toolResults(result.events).filter((r) => r.content.includes("Repeated tool call skipped"));
		expect(skipped.map((r) => r.turn)).toEqual([3]);
		expect(result.terminal?.type).toBe("error");
		expect(result.terminal?.error).toContain("doom loop detected");
		expect(result.providerTurns).toBeLessThanOrEqual(6);
		expect((20 - result.providerTurns) / 20).toBeGreaterThanOrEqual(0.7);
		expect(wasSteered(result.messages, "Same tool call(s) (Read) repeated")).toBe(true);
		console.log(`GEN-022 loop efficiency: keyPermutedTurns=${result.providerTurns}/20 saved=${20 - result.providerTurns} (>=70%)`);
	});

	test("key-permuted Read loop can recover immediately on turn 4", async () => {
		const result = await simulate({ maxTurns: 20, call: (turn) => turn <= 3 ? permuted(turn) : null });
		expect(result.providerTurns).toBe(4);
		expect(result.terminal?.type).toBe("done");
		expect(toolResults(result.events).some((r) => r.turn === 3 && r.content.includes("Repeated tool call skipped"))).toBe(true);
	});

	test("period-2 Read/Bash oscillation steers at 6 and stops by 12 (>=50% savings)", async () => {
		const result = await simulate({ maxTurns: 24, call: period2 });
		const skipped = toolResults(result.events).filter((r) => r.content.includes("Oscillating tool call cycle skipped"));
		expect(skipped.map((r) => r.turn)).toEqual([6]);
		expect(result.providerTurns).toBeLessThanOrEqual(12);
		expect(result.terminal?.type).toBe("error");
		expect(result.terminal?.error).toContain("oscillating tool call cycle");
		expect(wasSteered(result.messages, "Repeating 2-turn tool cycle (Read -> Bash)")).toBe(true);
		expect((24 - result.providerTurns) / 24).toBeGreaterThanOrEqual(0.5);
		console.log(`GEN-022 loop efficiency: oscillationTurns=${result.providerTurns}/24 saved=${24 - result.providerTurns} (period=2)`);
	});

	test("period-3 Grep/Read/Bash oscillation steers at 9 and recovers at 10", async () => {
		const result = await simulate({ maxTurns: 24, call: (turn) => turn <= 9 ? period3(turn) : null });
		expect(result.providerTurns).toBe(10);
		expect(result.terminal?.type).toBe("done");
		expect(toolResults(result.events).some((r) => r.turn === 9 && r.content.includes("Oscillating tool call cycle skipped"))).toBe(true);
		expect(wasSteered(result.messages, "Repeating 3-turn tool cycle (Grep -> Read -> Bash)")).toBe(true);
		expect((24 - result.providerTurns) / 24).toBeGreaterThanOrEqual(0.5);
		console.log(`GEN-022 loop efficiency: period3RecoveredTurns=${result.providerTurns}/24 saved=${24 - result.providerTurns}`);
	});

	test("stubborn period-3 cycle stops on second strike rather than reaching maxTurns", async () => {
		const result = await simulate({ maxTurns: 24, call: period3 });
		expect(result.providerTurns).toBeLessThanOrEqual(18);
		expect(result.terminal?.type).toBe("error");
		expect(result.terminal?.error).toContain("oscillating tool call cycle");
	});

	test("changing arguments in alternating Read/Bash cycles never false-positives", async () => {
		const result = await simulate({
			maxTurns: 24,
			call: (turn) => turn > 15 ? null : turn % 2 === 1
				? { name: "Read", input: { path: `a-${turn}.ts` } }
				: { name: "Bash", input: { command: `bun test part-${turn}` } },
		});
		expect(result.providerTurns).toBe(16);
		expect(result.terminal?.type).toBe("done");
		expect(toolResults(result.events).some((r) => r.content.includes("doom-loop guard"))).toBe(false);
		expect(wasSteered(result.messages, "-turn tool cycle")).toBe(false);
	});

	test("identical-output BashOutput is skipped by poll 5 and stops at 6, saving 76% of 25 turns", async () => {
		const result = await simulate({
			maxTurns: 25,
			call: () => ({ name: "BashOutput", input: { bash_id: "bg-hung" } }),
			output: () => "Status: running\\ncursor: 0:0\\n(no new output)",
		});
		// Unchanged non-blocking polls are skipped from the 5th one on and two
		// skipped polls end the turn, so the stall costs 6 provider turns.
		expect(result.providerTurns).toBe(6);
		expect(result.executedTools).toBe(4);
		expect(result.terminal?.type).toBe("error");
		expect(result.terminal?.error).toContain("Skipped redundant non-blocking BashOutput poll");
		expect(wasSteered(result.messages, "Stop polling BashOutput in a tight loop")).toBe(true);
		expect((25 - result.providerTurns) / 25).toBeGreaterThanOrEqual(0.6);
		console.log(`GEN-022 loop efficiency: stalledPollTurns=${result.providerTurns}/25 saved=${25 - result.providerTurns} (76%)`);
	});

	test("12 consecutive progressing polls (three identical at a time) never steer or stop", async () => {
		const result = await simulate({
			maxTurns: 25,
			call: (turn) => turn <= 12 ? { name: "BashOutput", input: { bash_id: "bg-live" } } : null,
			output: (executedTool) => `Status: running\\ncursor: ${Math.floor((executedTool - 1) / 3)}:0\\n(output)`,
		});
		expect(result.providerTurns).toBe(13);
		expect(result.executedTools).toBe(12);
		expect(result.terminal?.type).toBe("done");
		expect(wasSteered(result.messages, "Repeated BashOutput polls returned")).toBe(false);
		expect(result.events.some((event) => event.type === "error" && event.error?.includes("doom loop"))).toBe(false);
		console.log(`GEN-022 loop efficiency: progressingPolls=${result.executedTools} noFalsePositives=true`);
	});

	test("period-4 tool cycle stops cleanly instead of running to maxTurns", async () => {
		const seq: ToolSpec[] = [
			{ name: "Grep", input: { q: "x" } },
			{ name: "Read", input: { path: "a.ts" } },
			{ name: "Read", input: { path: "b.ts" } },
			{ name: "Bash", input: { command: "git status" } },
		];
		const result = await simulate({
			maxTurns: 30,
			call: (turn) => seq[(turn - 1) % 4]!,
		});
		expect(result.terminal?.type).toBe("error");
		expect(result.terminal?.error).toContain("doom loop detected");
		expect(result.providerTurns).toBeLessThanOrEqual(24);
	});

	test("doomLoopPolicy='recover' tolerates up to 5 repeats and recovers tool-free without 'doom loop detected' error", async () => {
		let providerTurns = 0;
		const provider: LLMProvider = {
			type: "openai" as never,
			model: "mock",
			async *complete(req): AsyncGenerator<CompletionEvent> {
				const turn = ++providerTurns;
				if (req.toolChoice === "none" || req.tools.length === 0) {
					yield { type: "text", content: "Recovered cleanly without failed status." };
					yield { type: "done", stopReason: "stop" };
					return;
				}
				if (turn <= 12) {
					yield { type: "text", content: `Checking ${turn}.` };
					yield { type: "tool_call", toolCall: { id: `c-${turn}`, name: "Bash", input: { command: "pytest -q" } } };
					yield { type: "done", stopReason: "tool_calls" };
					return;
				}
				yield { type: "text", content: "Finished." };
				yield { type: "done", stopReason: "stop" };
			},
			completeSync: async () => "",
			healthCheck: async () => true,
			listModels: async () => [],
		};
		const events: EngineEvent[] = [];
		for await (const ev of runAgent({
			provider,
			model: "mock",
			systemPrompt: "",
			maxTokens: 128,
			tools: [{ name: "Bash", description: "run", parametersJsonSchema: { type: "object" } }],
			prefixStableTools: true,
			maxTurns: 20,
			doomLoopPolicy: "recover",
			messages: [{ type: "user", content: "Run check" }],
			executeTool: async () => ({ content: "unchanged" }),
		})) {
			events.push(ev);
		}
		const terminal = events.findLast((e) => e.type === "done" || e.type === "error");
		expect(terminal?.type).toBe("done");
		expect(events.some((e) => e.type === "error")).toBe(false);
		expect(events.some((e) => e.type === "tool_result" && e.toolResult?.content.includes("doom-loop"))).toBe(false);
		expect(events.some((e) => e.type === "text" && e.content?.includes("Recovered cleanly"))).toBe(true);
	});
});
