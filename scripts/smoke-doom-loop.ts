#!/usr/bin/env bun

// Smoke test: doom loop detection (engine.ts, DOOM_LOOP_THRESHOLD).
//
// Two things must both be true:
//   (a) a model that repeats the SAME tool call, SAME args, TURN AFTER TURN
//       (no progress) is stopped with a doom-loop error before burning more
//       turns.
//   (b) a SINGLE turn that fans out several concurrency-safe calls with
//       identical args (a legitimate parallel batch, e.g. three Reads with
//       no input) is NOT mistaken for a loop, it must run to completion.
// (b) regressed a real bug: the prior implementation kept its dedup window
// PER CALL instead of PER TURN, so three parallel same-arg calls in one
// turn alone tripped the threshold, and the window was declared INSIDE the
// turn loop so it reset every turn, and could never actually see (a) either.

import type { EngineEvent, GateOutcome, ToolRunner } from "../src/agent/engine.ts";
import { runAgent } from "../src/agent/engine.ts";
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

const tc = (name: string, id: string, input: Record<string, unknown> = {}): ToolCall => ({
	id,
	name,
	input,
});

function scriptedProvider(turns: ToolCall[][]): LLMProvider {
	let turn = 0;
	return {
		type: "openai",
		model: "test",
		async *complete() {
			const calls = turns[turn];
			turn++;
			if (calls) {
				for (const call of calls) yield { type: "tool_call", toolCall: call };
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

function passthroughRunner(): ToolRunner {
	return {
		isConcurrencySafe: (name) => name === "Read",
		async gate(): Promise<GateOutcome> {
			return { approved: true };
		},
		async exec() {
			return { content: "ok" };
		},
	};
}

async function drive(turns: ToolCall[][]): Promise<EngineEvent[]> {
	const events: EngineEvent[] = [];
	for await (const ev of runAgent({
		provider: scriptedProvider(turns),
		systemPrompt: "",
		model: "test",
		maxTokens: 100,
		tools: [],
		executeTool: async () => ({ content: "LEGACY" }),
		toolRunner: passthroughRunner(),
		messages: [{ type: "user", content: "go" }],
		maxTurns: 10,
	})) {
		events.push(ev);
	}
	return events;
}

async function main(): Promise<void> {
	// (a) Bash "ls" repeated identically: the first streak (3 turns) injects a
	// steering warning instead of killing the run; a SECOND consecutive streak
	// (6 turns total) is the hard stop.
	{
		const sameCallEachTurn = Array.from({ length: 7 }, (_, i) => [
			tc("Bash", `t${i}`, { command: "ls" }),
		]);
		const events = await drive(sameCallEachTurn);
		const err = events.find((e) => e.type === "error");
		check(
			"repeated identical turns trip doom loop",
			Boolean(err && "error" in err && /doom loop/i.test(String(err.error))),
		);
		const warned = (err?.messages ?? []).filter(
			(m) => m.type === "user" && /Same tool call\(s\).*repeated/.test(m.content),
		);
		check("first streak injects a warning, not a kill", warned.length === 1);
		check("skipped repeat has an explicit error result", events.some(e => e.toolResult?.isError && /Repeated tool call skipped/.test(e.toolResult.content)));
	}

	// (b) One turn, three concurrency-safe Reads with identical (empty) args:
	// a legitimate parallel fan-out, must NOT be flagged.
	{
		const oneParallelTurn = [[tc("Read", "a"), tc("Read", "b"), tc("Read", "c")]];
		const events = await drive(oneParallelTurn);
		const err = events.find((e) => e.type === "error");
		check("single-turn parallel duplicate args do NOT trip doom loop", err === undefined);
		const done = events.find((e) => e.type === "done");
		check("run completes normally", done !== undefined);
	}

	// (c) Same tool, DIFFERENT args each turn -> never a loop.
	{
		const varyingTurns = Array.from({ length: 4 }, (_, i) => [
			tc("Bash", `t${i}`, { command: `echo ${i}` }),
		]);
		const events = await drive(varyingTurns);
		const err = events.find((e) => e.type === "error");
		check("varying args across turns never trips doom loop", err === undefined);
	}

	console.error(`\nsmoke-doom-loop: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
