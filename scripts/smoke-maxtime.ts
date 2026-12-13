#!/usr/bin/env bun

// Smoke test: the wall-clock loop guard (Auto Mode Timer / maxMs). A provider that
// keeps asking for a tool would loop until maxTurns; with maxMs far below the per-turn
// time, the loop must stop EARLY with a time-limit error instead. Control: with no
// maxMs, the turn-count guard fires instead. Hermetic, no live model.

import type { EngineEvent } from "../src/agent/engine.ts";
import { runQuery } from "../src/agent/query.ts";
import type { LLMProvider } from "../src/provider/provider.ts";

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

// Never finishes: every turn yields a tool_call. Each complete() awaits 30ms so a
// small maxMs budget is exceeded well before maxTurns.
function loopingProvider(): LLMProvider {
	return {
		type: "openai",
		model: "test",
		async *complete() {
			await delay(30);
			yield { type: "tool_call", toolCall: { id: "t", name: "Read", input: {} } };
			yield { type: "done", stopReason: "tool_calls" };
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

const TOOLS = [
	{ name: "Read", description: "d", parametersJsonSchema: { type: "object" } },
];

async function drive(opts: { maxTurns: number; maxMs?: number }): Promise<EngineEvent[]> {
	const events: EngineEvent[] = [];
	for await (const ev of runQuery({
		provider: loopingProvider(),
		systemPrompt: "",
		model: "test",
		maxTokens: 100,
		tools: TOOLS,
		executeTool: async () => ({ content: "ok" }),
		messages: [{ type: "user", content: "go" }],
		maxTurns: opts.maxTurns,
		maxMs: opts.maxMs,
	})) {
		events.push(ev);
	}
	return events;
}

const errText = (events: EngineEvent[]): string => {
	const e = events.find((x) => x.type === "error");
	return e ? String((e as { error?: unknown }).error ?? "") : "";
};

async function main(): Promise<void> {
	// maxMs (5ms) far below per-turn time (30ms): time guard fires before 50 turns.
	{
		const events = await drive({ maxTurns: 50, maxMs: 5 });
		check("loop stops on the time limit", errText(events).includes("time limit"));
		const toolResults = events.filter((e) => e.type === "tool_result").length;
		check("stopped early, well under maxTurns", toolResults < 50);
	}

	// Control: no maxMs → the turn-count guard fires instead.
	{
		const events = await drive({ maxTurns: 2 });
		check("without maxMs the turn-count guard fires (control)", errText(events).includes("max turns"));
	}

	console.error(`\nsmoke-maxtime: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
