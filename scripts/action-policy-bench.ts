#!/usr/bin/env bun
import { performance } from "node:perf_hooks";
import { runAgent } from "../src/agent/engine.ts";
import type { LLMProvider } from "../src/provider/provider.ts";
import type { ToolDefinition } from "../src/types/core.ts";

const tools: ToolDefinition[] = [{ name: "Read", description: "Read a file", parametersJsonSchema: { type: "object" } }];
const delayMs = Number(process.env.ACTION_BENCH_PROVIDER_MS ?? 25);

async function arm(actionNative: boolean) {
	let modelCalls = 0;
	let toolCalls = 0;
	const provider = {
		type: "openai",
		async *complete() {
			modelCalls++;
			await Bun.sleep(delayMs);
			yield { type: "tool_call", toolCall: { id: "provider-read", name: "Read", input: { path: "x" } } };
			yield { type: "done", stopReason: "tool_calls", usage: { input: 10, output: 5 } };
		},
	} as unknown as LLMProvider;
	const started = performance.now();
	for await (const _ of runAgent({
		provider, systemPrompt: "bench", model: "bench", maxTokens: 32, tools,
		executeTool: async () => { toolCalls++; return { content: "ok" }; },
		messages: [{ type: "user", content: "read x" }], maxTurns: 1,
		...(actionNative ? { actionPolicy: { select: async () => ({ action: "Read", input: { path: "x" }, confidence: 1 }) } } : {}),
	})) {}
	return { wallTimeMs: Math.round(performance.now() - started), modelCalls, toolCalls };
}

const baseline = await arm(false);
const candidate = await arm(true);
console.log(JSON.stringify({
	baseline, candidate,
	ratios: {
		wallTime: baseline.wallTimeMs === 0 ? null : candidate.wallTimeMs / baseline.wallTimeMs,
		modelCalls: baseline.modelCalls === 0 ? null : candidate.modelCalls / baseline.modelCalls,
		toolCalls: baseline.toolCalls === 0 ? null : candidate.toolCalls / baseline.toolCalls,
	},
}, null, 2));
