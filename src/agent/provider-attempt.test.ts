import { expect, test } from "bun:test";
import { runAgent, type EngineEvent, type RunAgentOptions } from "./engine.ts";

function options(extra: Partial<RunAgentOptions> = {}): RunAgentOptions {
	return {
		provider: {
			type: "openai", model: "fixture",
			async *complete() { yield { type: "text", content: "Finished." }; yield { type: "done", stopReason: "stop" }; },
			async completeSync() { return ""; }, async healthCheck() { return true; }, async listModels() { return []; },
		},
		model: "fixture", systemPrompt: "", messages: [], tools: [], maxTokens: 32,
		executeTool: async () => ({ content: "ok" }), ...extra,
	};
}

// Track the actual timers, including the stall guard; always clean up even on
// the failing baseline so this regression cannot leave the test process hung.
async function withTimers(check: (timers: Set<ReturnType<typeof setTimeout>>) => Promise<void>) {
	const originalSet = globalThis.setTimeout;
	const originalClear = globalThis.clearTimeout;
	const previous = process.env.SVELKA_THINKING_TIMEOUT_MS;
	const timers = new Set<ReturnType<typeof setTimeout>>();
	process.env.SVELKA_THINKING_TIMEOUT_MS = "60000";
	globalThis.setTimeout = ((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
		const timer = originalSet(callback, ms, ...args);
		timers.add(timer);
		return timer;
	}) as typeof setTimeout;
	globalThis.clearTimeout = ((timer) => {
		timers.delete(timer as ReturnType<typeof setTimeout>);
		originalClear(timer as ReturnType<typeof setTimeout>);
	}) as typeof clearTimeout;
	try { await check(timers); }
	finally {
		for (const timer of timers) originalClear(timer);
		globalThis.setTimeout = originalSet;
		globalThis.clearTimeout = originalClear;
		if (previous === undefined) delete process.env.SVELKA_THINKING_TIMEOUT_MS;
		else process.env.SVELKA_THINKING_TIMEOUT_MS = previous;
	}
}

test("tool schema failure starts neither a provider request nor a watchdog", async () => {
	await withTimers(async timers => {
		let calls = 0;
		const opts = options({ tools: () => { throw new Error("schema getter failed"); } });
		opts.provider.complete = async function* () { calls++; yield { type: "done", stopReason: "stop" }; };
		const errors: EngineEvent[] = [];
		for await (const event of runAgent(opts)) if (event.type === "error") errors.push(event);
		expect(errors).toHaveLength(1);
		expect(errors[0]?.error).toBe("schema getter failed");
		expect(calls).toBe(0);
		expect(timers.size).toBe(0);
	});
});

test("closing during context reduction leaves no attempt timers", async () => {
	await withTimers(async timers => {
		const stream = runAgent(options({ maxContextTokens: 4000, messages: [
			{ type: "assistant", content: "x".repeat(30000) },
			{ type: "user", content: "Continue." },
			{ type: "assistant", content: "Latest answer." },
		] }));
		let streamed = false;
		for await (const _event of stream) {
			// Context reduction no longer emits a user-facing notice, so reaching
			// the stream is the checkpoint here; trim behaviour itself is covered
			// by the compaction-trim suite.
			streamed = true;
			break;
		}
		expect(streamed).toBe(true);
		expect(timers.size).toBe(0);
	});
});

test("closing after partial text aborts the request and releases its generator", async () => {
	await withTimers(async timers => {
		let signal: AbortSignal | undefined;
		let closed = false;
		const opts = options();
		opts.provider.complete = async function* (request) {
			signal = request.signal;
			try { yield { type: "text", content: "partial" }; yield { type: "done", stopReason: "stop" }; }
			finally { closed = true; }
		};
		for await (const event of runAgent(opts)) if (event.type === "text") break;
		await Promise.resolve();
		expect(signal?.aborted).toBe(true);
		expect(closed).toBe(true);
		expect(timers.size).toBe(0);
	});
});

test("context rejection opens no provider request or attempt timers", async () => {
	await withTimers(async timers => {
		let calls = 0;
		const opts = options({ maxContextTokens: 1000, systemPrompt: "x".repeat(10000) });
		opts.provider.complete = async function* () { calls++; yield { type: "done", stopReason: "stop" }; };
		const events: EngineEvent[] = [];
		for await (const event of runAgent(opts)) events.push(event);
		expect(events.find(event => event.type === "error")?.error).toContain("context budget");
		expect(calls).toBe(0);
		expect(timers.size).toBe(0);
	});
});

test("usage accumulates across attempts without changing deferred tool event ordering", async () => {
	const opts = options();
	let turn = 0;
	opts.provider.complete = async function* () {
		if (++turn === 1) {
			yield { type: "thinking", content: "private" };
			yield { type: "tool_call", toolCall: { id: "a", name: "Read", input: {} } };
			yield { type: "text", content: "Inspecting." };
			yield { type: "done", stopReason: "tool_calls", usage: { input: 10, output: 2, cacheHit: 3, cacheMiss: 7 } };
		} else {
			yield { type: "text", content: "Finished." };
			yield { type: "done", stopReason: "stop", usage: { input: 20, output: 4, cacheHit: 5, cacheMiss: 15 } };
		}
	};
	const events: EngineEvent[] = [];
	for await (const event of runAgent(opts)) events.push(event);
	expect(events.filter(event => ["thinking", "text", "usage", "tool_call", "tool_result"].includes(event.type)).map(event => event.type))
		.toEqual(["thinking", "text", "usage", "tool_call", "tool_result", "text", "usage"]);
	expect(events.filter(event => event.type === "usage").map(event => event.usage)).toEqual([
		{ input: 10, output: 2, cacheHit: 3, cacheMiss: 7 },
		{ input: 30, output: 6, cacheHit: 8, cacheMiss: 22 },
	]);
	expect(events.find(event => event.type === "done")).toMatchObject({
		usage: { input: 30, output: 6, cacheHit: 8, cacheMiss: 22 }, contextTokens: 20,
	});
});

for (const stopReason of [undefined, "length", "max_tokens", "content_filter"]) {
	test(`incomplete response (${stopReason ?? "EOF"}) cannot execute collected tools`, async () => {
		const opts = options();
		let executed = 0;
		opts.executeTool = async () => { executed++; return { content: "unexpected" }; };
		opts.provider.complete = async function* () {
			yield { type: "tool_call", toolCall: { id: "a", name: "Write", input: {} } };
			if (stopReason !== undefined) yield { type: "done", stopReason };
		};
		const events: EngineEvent[] = [];
		for await (const event of runAgent(opts)) events.push(event);
		expect(executed).toBe(0);
		expect(events.filter(event => event.type === "error")).toHaveLength(1);
		expect(events.some(event => event.type === "done" || event.type === "tool_call")).toBe(false);
	});
}

test("provider tool calls without an id fail before any execution escapes", async () => {
	const opts = options();
	let executed = 0;
	opts.executeTool = async () => { executed++; return { content: "unexpected" }; };
	opts.provider.complete = async function* () {
		yield { type: "tool_call", toolCall: { id: "", name: "Write", input: {} } };
		yield { type: "done", stopReason: "tool_calls" };
	};
	const events: EngineEvent[] = [];
	for await (const event of runAgent(opts)) events.push(event);
	expect(executed).toBe(0);
	expect(events.find(event => event.type === "error")?.error).toContain("without a usable id");
	expect(events.some(event => event.type === "tool_call" || event.type === "tool_result")).toBe(false);
});

test("duplicate provider tool call ids fail before ambiguous results can execute", async () => {
	const opts = options();
	let executed = 0;
	opts.executeTool = async () => { executed++; return { content: "unexpected" }; };
	opts.provider.complete = async function* () {
		yield { type: "tool_call", toolCall: { id: "same-id", name: "Read", input: { file_path: "a" } } };
		yield { type: "tool_call", toolCall: { id: "same-id", name: "Write", input: { file_path: "b" } } };
		yield { type: "done", stopReason: "tool_calls" };
	};
	const events: EngineEvent[] = [];
	for await (const event of runAgent(opts)) events.push(event);
	expect(executed).toBe(0);
	expect(events.find(event => event.type === "error")?.error).toContain("duplicate tool call id");
	expect(events.some(event => event.type === "tool_call" || event.type === "tool_result")).toBe(false);
});
