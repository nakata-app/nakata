#!/usr/bin/env bun

// Smoke test: parallel tool execution (gate/exec split).
//
// The engine runs a turn's tool calls through an optional two-phase ToolRunner:
//   (a) the GATE (permission/ask) runs strictly SERIALLY, at most one
//       interactive ask in flight, mode-mutating effects visible in order;
//   (b) the EXECUTION of concurrency-safe tools OVERLAPS, capped, with results
//       yielded on completion and retained in INPUT order for model history;
//   (c) a denied call returns its error and is NEVER executed;
//   (d) non-concurrency-safe tools stay fully serial (no overlap).
//
// The proof is non-vacuous by CONTRAST: identical drivers with the only
// difference being the concurrency-safe flag yield maxConcurrency >= 2 (safe)
// vs == 1 (non-safe). Hermetic, no live model, no network.

import type {
	EngineEvent,
	GateOutcome,
	ToolRunner,
} from "../src/agent/engine.ts";
import { runAgent } from "../src/agent/engine.ts";
import { runQuery } from "../src/agent/query.ts";
import type { LLMProvider } from "../src/provider/provider.ts";
import type { ToolCall } from "../src/types/core.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const tc = (name: string, id: string): ToolCall => ({ id, name, input: {} });
const eq = (a: unknown, b: unknown): boolean =>
	JSON.stringify(a) === JSON.stringify(b);

// A provider that emits `turn0` tool calls on the first turn, then stops (text +
// done, no tool calls) so the engine loop terminates after one tool round.
function oneRoundProvider(turn0: ToolCall[]): LLMProvider {
	let turn = 0;
	return {
		type: "openai",
		model: "test",
		async *complete() {
			if (turn++ === 0) {
				for (const call of turn0) yield { type: "tool_call", toolCall: call };
				yield { type: "done", stopReason: "tool_calls" };
			} else {
				yield { type: "text", content: "ok" };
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
			return ["test"];
		},
	} as unknown as LLMProvider;
}

interface RunnerState {
	execConcurrent: number;
	execMaxConcurrent: number;
	asksInFlight: number;
	asksMaxInFlight: number;
	gateOrder: string[];
	execCompletionOrder: string[];
	executed: Set<string>;
	legacyExecutorCalled: boolean;
}

// An instrumented ToolRunner that records gate/exec concurrency so the test can
// prove serial gating + overlapping execution.
function instrumented(opts: {
	safe: Set<string>;
	deny?: Set<string>;
	ask?: Set<string>;
	delayMs?: number;
	execDelayMs?: number;
}): { runner: ToolRunner; state: RunnerState } {
	const d = opts.delayMs ?? 15;
	const state: RunnerState = {
		execConcurrent: 0,
		execMaxConcurrent: 0,
		asksInFlight: 0,
		asksMaxInFlight: 0,
		gateOrder: [],
		execCompletionOrder: [],
		executed: new Set(),
		legacyExecutorCalled: false,
	};
	const runner: ToolRunner = {
		isConcurrencySafe: (name) => opts.safe.has(name),
		async gate(call): Promise<GateOutcome> {
			state.gateOrder.push(call.name);
			if (opts.deny?.has(call.name)) {
				return { approved: false, result: { content: `denied ${call.name}`, isError: true } };
			}
			if (opts.ask?.has(call.name)) {
				state.asksInFlight++;
				state.asksMaxInFlight = Math.max(state.asksMaxInFlight, state.asksInFlight);
				await delay(d);
				state.asksInFlight--;
			}
			return { approved: true };
		},
		async exec(call) {
			state.execConcurrent++;
			state.execMaxConcurrent = Math.max(state.execMaxConcurrent, state.execConcurrent);
			await delay(opts.execDelayMs ?? d);
			state.executed.add(call.name);
			state.execCompletionOrder.push(call.name);
			state.execConcurrent--;
			return { content: `ran ${call.id}` };
		},
	};
	return { runner, state };
}

async function driveEngine(turn0: ToolCall[], runner: ToolRunner, state: RunnerState): Promise<EngineEvent[]> {
	const events: EngineEvent[] = [];
	for await (const ev of runAgent({
		provider: oneRoundProvider(turn0),
		systemPrompt: "",
		model: "test",
		maxTokens: 100,
		tools: [],
		executeTool: async () => {
			state.legacyExecutorCalled = true;
			return { content: "LEGACY" };
		},
		toolRunner: runner,
		messages: [{ type: "user", content: "go" }],
		maxTurns: 4,
	})) {
		events.push(ev);
	}
	return events;
}

const resultIds = (events: EngineEvent[]): string[] =>
	events
		.filter((e) => e.type === "tool_result")
		.map((e) => (e as { toolResult?: { toolCallId?: string } }).toolResult?.toolCallId ?? "");

const historyResultIds = (events: EngineEvent[]): string[] =>
	(events.findLast(e => e.type === "done")?.messages ?? [])
		.flatMap(m => m.type === "tool_result" ? [m.toolCallId] : []);

async function main(): Promise<void> {
	// T1, three concurrency-safe reads overlap; results in input order.
	{
		const calls = [tc("Read", "a"), tc("Read", "b"), tc("Read", "c")];
		const { runner, state } = instrumented({ safe: new Set(["Read"]) });
		const events = await driveEngine(calls, runner, state);
		check("T1 three tool_results emitted", resultIds(events).length === 3);
		check("T1 concurrency-safe reads overlapped (max>=2)", state.execMaxConcurrent >= 2);
		check("T1 model history in INPUT order", eq(historyResultIds(events), ["a", "b", "c"]));
		check("T1 legacy executor untouched (runner path)", state.legacyExecutorCalled === false);
	}

	// T2, KEY: safe tools that require an ask are gated SERIALLY (one ask in
	// flight) yet still EXECUTE concurrently afterwards. This is the whole point
	// of the gate/exec split.
	{
		const calls = [tc("Read", "a"), tc("Read", "b")];
		const { runner, state } = instrumented({ safe: new Set(["Read"]), ask: new Set(["Read"]), delayMs: 10, execDelayMs: 50 });
		await driveEngine(calls, runner, state);
		check("T2 asks serialized (never two in flight)", state.asksMaxInFlight === 1);
		check("T2 execution still overlapped after serial gate", state.execMaxConcurrent >= 2);
	}

	// T3, a denied call returns its error, is NEVER executed, and does not
	// disturb input order (deny is absolute).
	{
		const calls = [tc("Read", "a"), tc("Write", "b"), tc("Read", "c")];
		const { runner, state } = instrumented({ safe: new Set(["Read"]), deny: new Set(["Write"]) });
		const events = await driveEngine(calls, runner, state);
		check("T3 results in INPUT order with denied in place", eq(resultIds(events), ["a", "b", "c"]));
		const bErr = events.find(
			(e) => e.type === "tool_result" && (e as { toolResult?: { toolCallId?: string } }).toolResult?.toolCallId === "b",
		);
		check("T3 denied tool result isError", Boolean((bErr as { toolResult?: { isError?: boolean } })?.toolResult?.isError));
		check("T3 denied tool NEVER executed", state.executed.has("Write") === false);
		check("T3 the reads still executed", state.executed.has("Read") === true);
	}

	// T4, CONTRAST: identical to T1 but the tool is NOT concurrency-safe → fully
	// serial, max concurrency 1. Proves the overlap in T1 is real and flag-gated.
	{
		const calls = [tc("Write", "a"), tc("Write", "b"), tc("Write", "c")];
		const { runner, state } = instrumented({ safe: new Set(["Read"]) }); // Write not safe
		await driveEngine(calls, runner, state);
		check("T4 non-safe tools did NOT overlap (max==1)", state.execMaxConcurrent === 1);
	}

	// T5, mixed turn: a non-safe call before a safe run does not overlap the run,
	// and completes BEFORE the run starts (serial boundary preserved).
	{
		const calls = [tc("Bash", "a"), tc("Read", "b"), tc("Read", "c")];
		const { runner, state } = instrumented({ safe: new Set(["Read"]) }); // Bash not safe
		await driveEngine(calls, runner, state);
		check("T5 only the two reads overlap (max==2)", state.execMaxConcurrent === 2);
		check("T5 non-safe Bash completed before the reads", state.execCompletionOrder[0] === "Bash");
	}

	// T6, INTEGRATION through runQuery: the toolIsConcurrencySafe wiring turns
	// parallelism on end-to-end (no permission/hooks), preserving output order.
	{
		let concurrent = 0;
		let maxConcurrent = 0;
		const order: string[] = [];
		const events: EngineEvent[] = [];
		for await (const ev of runQuery({
			provider: oneRoundProvider([tc("Read", "a"), tc("Read", "b"), tc("Read", "c")]),
			systemPrompt: "",
			model: "test",
			maxTokens: 100,
			tools: [{ name: "Read", description: "d", parametersJsonSchema: { type: "object" } }],
			executeTool: async (call) => {
				concurrent++;
				maxConcurrent = Math.max(maxConcurrent, concurrent);
				await delay(15);
				order.push(call.id);
				concurrent--;
				return { content: "ok" };
			},
			toolIsConcurrencySafe: (name) => name === "Read",
			messages: [{ type: "user", content: "go" }],
			maxTurns: 4,
		})) {
			events.push(ev);
		}
		check("T6 runQuery wiring → reads overlapped (max>=2)", maxConcurrent >= 2);
		check("T6 runQuery results follow execution completion", eq(resultIds(events), order));
		check("T6 model history in INPUT order", eq(historyResultIds(events), ["a", "b", "c"]));
	}

	console.error(`\nsmoke-parallel-tools: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
