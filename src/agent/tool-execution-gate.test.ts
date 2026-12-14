// The gate (PreToolUse hook + permission engine) is shared by the streaming
// executor and the safe batch. On both, a broken gate becomes a failed tool
// result instead of an exception thrown into the turn, and a skip reason or an
// aborted signal cancels before the gate runs.

import { expect, test } from "bun:test";
import { LocalToolOperationManager } from "./operation-runtime.ts";
import { executeTurnTools, startSafeToolBatch, type ToolResult, type ToolRunner } from "./tool-execution.ts";
import type { ToolCall } from "../types/core.ts";

const call = (id: string): ToolCall => ({ id, name: "Read", input: {} });

async function streamed(calls: ToolCall[], runner: ToolRunner, extra: { skipReason?: string; signal?: AbortSignal } = {}): Promise<ToolResult[]> {
	const out: Array<{ index: number; result: ToolResult }> = [];
	for await (const item of executeTurnTools(calls, { executeTool: runner.exec, toolRunner: runner, ...extra })) out.push(item);
	return out.sort((a, b) => a.index - b.index).map((item) => item.result);
}

async function batched(calls: ToolCall[], runner: ToolRunner, extra: { skipReason?: string; signal?: AbortSignal } = {}): Promise<ToolResult[]> {
	const batch = await startSafeToolBatch(calls, { toolRunner: runner, operationManager: new LocalToolOperationManager(), ...extra });
	expect(batch?.operations).toEqual([]);
	return [...(batch?.immediate ?? [])].sort((a, b) => a.index - b.index).map((item) => item.result);
}

function counting(gate: ToolRunner["gate"]): ToolRunner & { gated: () => number } {
	let n = 0;
	return {
		gate: async (c) => { n++; return gate(c); },
		exec: async () => { throw new Error("must not execute"); },
		isConcurrencySafe: () => true,
		gated: () => n,
	};
}

for (const [name, run] of [["streaming", streamed], ["batch", batched]] as const) {
	test(`${name}: a throwing gate becomes a failed result`, async () => {
		const runner = counting(async () => { throw new Error("hook crashed"); });
		expect(await run([call("a")], runner)).toEqual([{ content: "hook crashed", isError: true }]);
	});

	test(`${name}: a skip reason cancels every call before the gate`, async () => {
		const runner = counting(async () => ({ approved: true }));
		expect(await run([call("a"), call("b")], runner, { skipReason: "turn interrupted" })).toEqual([
			{ content: "turn interrupted", isError: true },
			{ content: "turn interrupted", isError: true },
		]);
		expect(runner.gated()).toBe(0);
	});

	test(`${name}: an aborted signal cancels with the default message`, async () => {
		const ac = new AbortController();
		ac.abort();
		const runner = counting(async () => ({ approved: true }));
		expect(await run([call("a")], runner, { signal: ac.signal })).toEqual([{ content: "Tool cancelled before execution.", isError: true }]);
		expect(runner.gated()).toBe(0);
	});
}
