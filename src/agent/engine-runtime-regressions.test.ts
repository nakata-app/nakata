import { describe, expect, test } from "bun:test";
import { runAgent, withStallGuard, type EngineEvent, type RunAgentOptions } from "./engine.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type { CompletionEvent, CompletionRequest, ConversationMessage } from "../types/core.ts";
import { sanitizeToolPairing } from "../provider/message-sanitize.ts";
import { estimateTokens, fitContextBudget } from "./compaction.ts";

function provider(complete: LLMProvider["complete"]): LLMProvider {
	return { type: "openai" as never, model: "mock", complete,
		completeSync: async () => "", healthCheck: async () => true, listModels: async () => [] };
}
function options(complete: LLMProvider["complete"], extra: Partial<RunAgentOptions> = {}): RunAgentOptions {
	return { provider: provider(complete), model: "mock", systemPrompt: "", maxTokens: 32,
		tools: [], messages: [{ type: "user", content: "Inspect the files." }],
		executeTool: async () => ({ content: "ok" }), maxTurns: 5, ...extra };
}
async function collect(opts: RunAgentOptions): Promise<EngineEvent[]> {
	const events: EngineEvent[] = [];
	for await (const event of runAgent(opts)) events.push(event);
	return events;
}
const call = (id: string): CompletionEvent => ({ type: "tool_call", toolCall: { id, name: "Read", input: { path: "x" } } });
const stop: CompletionEvent = { type: "done", stopReason: "stop" };
const toolStop: CompletionEvent = { type: "done", stopReason: "tool_calls" };

describe("engine runtime regressions", () => {
	test("transport exceptions remain failures after partial text", async () => {
		const events = await collect(options(async function* () {
			yield { type: "text", content: "partial answer" };
			throw new Error("transport_broke");
		}));
		expect(events.find(e => e.type === "error")?.error).toContain("transport_broke");
		expect(events.some(e => e.type === "done")).toBe(false);
	});
	test("EOF after partial text cannot become verified completion", async () => {
		const events = await collect(options(async function* () { yield { type: "text", content: "partial" }; }));
		expect(events.some(e => e.type === "error")).toBe(true);
		expect(events.some(e => e.outcome === "VERIFIED")).toBe(false);
	});
	test("closing a guarded stream releases the underlying generator", async () => {
		let closed = false;
		const source = (async function* () { try { yield 1; yield 2; } finally { closed = true; } })();
		for await (const _ of withStallGuard(source, 100, () => {})) break;
		await Promise.resolve();
		expect(closed).toBe(true);
	});
	test("a bounded empty post-tool stop is inconclusive, not verified", async () => {
		let turn = 0;
		const events = await collect(options(async function* () {
			if (++turn === 1) { yield call("a"); yield toolStop; } else yield stop;
		}, { maxTurns: 8 }));
		expect(turn).toBe(7);
		expect(events.find(e => e.type === "error")?.outcome).toBe("INCONCLUSIVE");
		expect(events.some(e => e.type === "done")).toBe(false);
	});
	test("cumulative input budget forces a tool-free finalization pass", async () => {
		const previous = process.env.SVELKA_MAX_RUN_INPUT_TOKENS;
		process.env.SVELKA_MAX_RUN_INPUT_TOKENS = "700000";
		let turn = 0;
		const toolsSeen: number[] = [];
		try {
			const events = await collect(options(async function* (req) {
				turn++;
				toolsSeen.push(req.tools.length);
				if (turn <= 2) {
					yield call(String(turn));
					yield { type: "done", stopReason: "tool_calls", usage: { input: 400000, output: 10 } };
					return;
				}
				expect(req.messages.some(m => m.type === "system" && m.content.includes("Cumulative input budget reached"))).toBe(true);
				yield { type: "text", content: "Final answer from gathered evidence." };
				yield { type: "done", stopReason: "stop", usage: { input: 50000, output: 20 } };
			}, { tools: [{ name: "Read", description: "read", parametersJsonSchema: { type: "object" } }] }));
			expect(toolsSeen).toEqual([1, 1, 0]);
			expect(events.find(e => e.type === "done")?.outcome).toBe("VERIFIED");
		} finally {
			if (previous === undefined) delete process.env.SVELKA_MAX_RUN_INPUT_TOKENS;
			else process.env.SVELKA_MAX_RUN_INPUT_TOKENS = previous;
		}
	});
	test("doom steering never submits dangling calls", async () => {
		let turn = 0;
		const unmatched: string[] = [];
		await collect(options(async function* (req) {
			const answered = new Set(req.messages.flatMap(m => m.type === "tool_result" ? [m.toolCallId] : []));
			unmatched.push(...req.messages.flatMap(m => m.type === "assistant" ? (m.toolCalls ?? []).filter(c => !answered.has(c.id)).map(c => c.id) : []));
			if (++turn < 4) { yield call(String(turn)); yield toolStop; }
			else { yield { type: "text", content: "Finished." }; yield stop; }
		}));
		expect(unmatched).toEqual([]);
	});
	test("new instructions cannot split a tool response group", async () => {
		let turn = 0;
		let queued = false;
		let sent: ConversationMessage[] = [];
		await collect(options(async function* (req) {
			if (++turn === 1) { yield call("a"); yield call("b"); yield toolStop; }
			else { sent = sanitizeToolPairing(req.messages); yield { type: "text", content: "Finished." }; yield stop; }
		}, { executeTool: async () => { queued = true; return { content: "data" }; },
			drainPendingUserMessages: () => { if (!queued) return []; queued = false; return ["new instruction"]; } }));
		expect(sent.flatMap(m => m.type === "tool_result" ? [m.toolCallId] : [])).toEqual(["a", "b"]);
		expect(sent.at(-1)?.content).toBe("new instruction");
	});
	test("fast results are published while a slower sibling is still running", async () => {
		let turn = 0;
		let release!: () => void;
		const slow = new Promise<void>(resolve => { release = resolve; });
		let slowFinished = false;
		const timer = setTimeout(release, 300);
		try {
			let observed = false;
			for await (const event of runAgent(options(async function* () {
				if (++turn === 1) { yield call("slow"); yield call("fast"); yield toolStop; }
				else { yield { type: "text", content: "Finished." }; yield stop; }
			}, { toolRunner: { gate: async () => ({ approved: true }), isConcurrencySafe: () => true,
				exec: async c => { if (c.id === "slow") { await slow; slowFinished = true; } return { content: c.id }; } } }))) {
				if (event.type === "tool_result" && event.toolResult?.toolCallId === "fast") {
					observed = !slowFinished;
					release();
				}
			}
			expect(observed).toBe(true);
		} finally { clearTimeout(timer); release(); }
	});
	test("every model call bounds recent oversized tool output", async () => {
		let turn = 0;
		let largest = 0;
		await collect(options(async function* (req: CompletionRequest) {
			largest = Math.max(largest, estimateTokens(req.messages));
			if (++turn === 1) { for (let i = 0; i < 6; i++) yield call(String(i)); yield toolStop; }
			else { yield { type: "text", content: "Finished." }; yield stop; }
		}, { executeTool: async () => ({ content: "x".repeat(400_000) }) }));
		expect(largest).toBeLessThan(150_000);
	});
	test("old reasoning is evicted as whole groups without changing the source transcript", () => {
		const history: ConversationMessage[] = [{ type: "user", content: "original task" }];
		for (let i = 0; i < 10; i++) history.push(
			{ type: "assistant", content: "", thinking: "r".repeat(5000), toolCalls: [{ id: String(i), name: "Read", input: {} }] },
			{ type: "tool_result", toolCallId: String(i), toolName: "Read", content: "data" });
		const before = JSON.stringify(history);
		const fitted = fitContextBudget(history, 5000);
		expect(estimateTokens(fitted.messages)).toBeLessThan(5000);
		expect(sanitizeToolPairing(fitted.messages)).toEqual(fitted.messages);
		expect(fitted.messages.some(m => m.content === "original task")).toBe(true);
		expect(fitted.messages.at(-1)?.content).toBe("data");
		expect(JSON.stringify(history)).toBe(before);
	});
	test("oversized instructions fail before any provider request", async () => {
		let calls = 0;
		const events = await collect(options(async function* () { calls++; yield stop; }, {
			maxContextTokens: 3000, systemPrompt: "s".repeat(10_000),
		}));
		expect(calls).toBe(0);
		expect(events.find(e => e.type === "error")?.error).toContain("context budget");
	});
	test("cancellation does not start subsequent serial tools or lose completed results", async () => {
		const controller = new AbortController();
		const executed: string[] = [];
		const events = await collect(options(async function* () { yield call("a"); yield call("b"); yield toolStop; }, {
			signal: controller.signal,
			executeTool: async c => { executed.push(c.id); controller.abort(); return { content: "finished" }; },
		}));
		expect(executed).toEqual(["a"]);
		expect(events.filter(e => e.type === "tool_result")).toHaveLength(2);
		expect(events.find(e => e.toolResult?.toolCallId === "b")?.toolResult?.isError).toBe(true);
	});
	test("a token-limit stop with partial text is not verified", async () => {
		const events = await collect(options(async function* () {
			yield { type: "text", content: "partial answer" }; yield { type: "done", stopReason: "length" };
		}));
		expect(events.some(e => e.outcome === "VERIFIED")).toBe(false);
	});
	test("throwing on a steering abort still resumes with the new instruction", async () => {
		const interrupt = new AbortController();
		let turn = 0;
		let queued = false;
		const events: EngineEvent[] = [];
		for await (const event of runAgent(options(async function* (request) {
			if (++turn === 1) {
				yield { type: "thinking", content: "working" };
				if (request.signal?.aborted) throw new Error("aborted");
			} else {
				expect(request.messages.at(-1)?.content).toBe("new instruction");
				yield { type: "text", content: "Handled." }; yield stop;
			}
		}, { steering: { signal: () => interrupt.signal, acknowledge: () => {} },
			drainPendingUserMessages: () => { if (!queued) return []; queued = false; return ["new instruction"]; } }))) {
			events.push(event);
			if (event.type === "thinking") { queued = true; interrupt.abort(); }
		}
		expect(turn).toBe(2);
		expect(events.some(e => e.type === "error")).toBe(false);
	});
	test("a later permission prompt cannot hide an already completed result", async () => {
		let turn = 0;
		let release!: () => void;
		let approvedSecond = false;
		const approval = new Promise<void>(resolve => { release = resolve; });
		const timer = setTimeout(release, 300);
		let publishedBeforeApproval = false;
		try {
			for await (const event of runAgent(options(async function* () {
				if (++turn === 1) { yield call("a"); yield call("b"); yield toolStop; }
				else { yield { type: "text", content: "Finished." }; yield stop; }
			}, { toolRunner: { isConcurrencySafe: () => true,
				gate: async c => { if (c.id === "b") { await approval; approvedSecond = true; } return { approved: true }; },
				exec: async () => ({ content: "data" }),
			} }))) {
				if (event.toolResult?.toolCallId === "a") { publishedBeforeApproval = !approvedSecond; release(); }
			}
			expect(publishedBeforeApproval).toBe(true);
		} finally { clearTimeout(timer); release(); }
	});
});

test("token-limit truncation with partial text recovers via continuation instead of erroring", async () => {
	let turn = 0;
	const texts: string[] = [];
	let errorSeen: string | undefined;
	for await (const event of runAgent(options(async function* () {
		if (++turn === 1) { yield { type: "text", content: "Kısmi cevap başladı, devam ediyor" }; yield { type: "done", stopReason: "length" }; }
		else { texts.push("second"); yield { type: "text", content: "cümle tamamlandı." }; yield stop; }
	}))) {
		if (event.type === "text" && event.content && event.content !== "-") texts.push(event.content);
		if (event.type === "error" && !errorSeen) errorSeen = event.error;
	}
	expect(texts.join(" ")).toContain("cümle tamamlandı");
	expect(errorSeen).toBeUndefined();
});

test("a slow safe tool overlaps the next provider turn without persisting the running placeholder", async () => {
	const previous = process.env.SVELKA_ASYNC_TOOL_GRACE_MS;
	process.env.SVELKA_ASYNC_TOOL_GRACE_MS = "5";
	let turn = 0;
	let release!: () => void;
	const blocked = new Promise<void>(resolve => { release = resolve; });
	let sawRunning = false;
	try {
		const events = await collect(options(async function* (req) {
			if (++turn === 1) { yield call("slow"); yield toolStop; return; }
			const toolResult = req.messages.find(m => m.type === "tool_result" && m.toolCallId === "slow");
			sawRunning = toolResult?.type === "tool_result" && toolResult.content.includes("still running");
			release();
			yield { type: "text", content: "Finished." }; yield stop;
		}, { toolRunner: { gate: async () => ({ approved: true }), isConcurrencySafe: () => true,
			exec: async () => { await blocked; return { content: "real result" }; } } }));
		expect(sawRunning).toBe(true);
		const firstBoundary = events.findIndex(e => e.type === "turn_done");
		const speculativeText = events.findIndex((e, i) => i > firstBoundary && e.type === "text");
		const realResultEvent = events.findIndex((e, i) => i > firstBoundary && e.type === "tool_result" && e.toolResult?.toolCallId === "slow");
		expect(firstBoundary).toBeGreaterThan(-1);
		expect(speculativeText).toBeGreaterThan(firstBoundary);
		expect(realResultEvent).toBeGreaterThan(firstBoundary);
		const done = events.find(e => e.type === "done");
		const canonical = done?.messages ?? [];
		expect(canonical.filter(m => m.type === "tool_result" && m.toolCallId === "slow")).toHaveLength(1);
		expect(canonical.some(m => m.type === "tool_result" && m.content.includes("still running"))).toBe(false);
		expect(canonical.some(m => m.type === "tool_result" && m.content === "real result")).toBe(true);
	} finally {
		release?.();
		if (previous === undefined) delete process.env.SVELKA_ASYNC_TOOL_GRACE_MS; else process.env.SVELKA_ASYNC_TOOL_GRACE_MS = previous;
	}
});

test("a slow mutation tool remains blocking past the async grace", async () => {
	const previous = process.env.SVELKA_ASYNC_TOOL_GRACE_MS;
	process.env.SVELKA_ASYNC_TOOL_GRACE_MS = "1";
	let turn = 0;
	let release!: () => void;
	const blocked = new Promise<void>(resolve => { release = resolve; });
	let secondProviderStarted = false;
	try {
		const run = collect(options(async function* () {
			if (++turn === 1) { yield { type: "tool_call", toolCall: { id: "write", name: "Write", input: {} } }; yield toolStop; return; }
			secondProviderStarted = true; yield { type: "text", content: "done" }; yield stop;
		}, { toolRunner: { gate: async () => ({ approved: true }), isConcurrencySafe: () => false,
			exec: async () => { await blocked; return { content: "written" }; } } }));
		await new Promise(resolve => setTimeout(resolve, 10));
		expect(secondProviderStarted).toBe(false);
		release();
		await run;
		expect(secondProviderStarted).toBe(true);
	} finally { release?.(); if (previous === undefined) delete process.env.SVELKA_ASYNC_TOOL_GRACE_MS; else process.env.SVELKA_ASYNC_TOOL_GRACE_MS = previous; }
});

test("a safe tool that settles inside grace does not create a running overlay turn", async () => {
	const previous = process.env.SVELKA_ASYNC_TOOL_GRACE_MS;
	process.env.SVELKA_ASYNC_TOOL_GRACE_MS = "50";
	let turn = 0; let sawRunning = false;
	try {
		await collect(options(async function* (req) {
			if (++turn === 1) { yield call("fast"); yield toolStop; return; }
			sawRunning = req.messages.some(m => m.type === "tool_result" && m.content.includes("still running"));
			yield { type: "text", content: "done" }; yield stop;
		}, { toolRunner: { gate: async () => ({ approved: true }), isConcurrencySafe: () => true, exec: async () => ({ content: "fast result" }) } }));
		expect(sawRunning).toBe(false);
	} finally { if (previous === undefined) delete process.env.SVELKA_ASYNC_TOOL_GRACE_MS; else process.env.SVELKA_ASYNC_TOOL_GRACE_MS = previous; }
});


test("a safe tool that settles inside grace still yields its tool_result", async () => {
	const previous = process.env.SVELKA_ASYNC_TOOL_GRACE_MS;
	process.env.SVELKA_ASYNC_TOOL_GRACE_MS = "50";
	let turn = 0;
	try {
		const events = await collect(options(async function* () {
			if (++turn === 1) { yield call("fast"); yield toolStop; return; }
			yield { type: "text", content: "done" }; yield stop;
		}, { toolRunner: { gate: async () => ({ approved: true }), isConcurrencySafe: () => true, exec: async () => ({ content: "fast result" }) } }));
		const results = events.filter((e) => e.type === "tool_result");
		expect(results.map((e) => e.type === "tool_result" && e.toolResult)).toEqual([
			{ toolCallId: "fast", content: "fast result", isError: undefined },
		]);
	} finally { if (previous === undefined) delete process.env.SVELKA_ASYNC_TOOL_GRACE_MS; else process.env.SVELKA_ASYNC_TOOL_GRACE_MS = previous; }
});

test("steering during a detached safe tool stays after the synthetic result and canonical real result", async () => {
	const previous = process.env.SVELKA_ASYNC_TOOL_GRACE_MS;
	process.env.SVELKA_ASYNC_TOOL_GRACE_MS = "5";
	let turn = 0; let queued = true; let detachedStarted = false; let release!: () => void;
	const blocked = new Promise<void>(resolve => { release = resolve; });
	let providerOrder: string[] = [];
	try {
		const events = await collect(options(async function* (req) {
			if (++turn === 1) { yield call("slow"); yield toolStop; return; }
			providerOrder = req.messages.slice(-3).map(m => m.type);
			release(); yield { type: "text", content: "Handled." }; yield stop;
		}, { toolRunner: { gate: async () => ({ approved: true }), isConcurrencySafe: () => true, exec: async () => { detachedStarted = true; await blocked; return { content: "real" }; }, },
			drainPendingUserMessages: () => { if (!queued || !detachedStarted) return []; queued = false; return ["new instruction"]; } }));
		expect(providerOrder).toEqual(["assistant", "tool_result", "user"]);
		const canonical = events.find(e => e.type === "done")?.messages ?? [];
		const real = canonical.findIndex(m => m.type === "tool_result" && m.toolCallId === "slow");
		const user = canonical.findIndex((m, i) => i > real && m.type === "user" && m.content === "new instruction");
		expect(real).toBeGreaterThan(-1); expect(user).toBeGreaterThan(real);
	} finally { release?.(); if (previous === undefined) delete process.env.SVELKA_ASYNC_TOOL_GRACE_MS; else process.env.SVELKA_ASYNC_TOOL_GRACE_MS = previous; }
});

test("two slow safe tools stream without overlay (detach is single-only)", async () => {
	const previous = process.env.SVELKA_ASYNC_TOOL_GRACE_MS;
	process.env.SVELKA_ASYNC_TOOL_GRACE_MS = "5";
	let turn = 0; let release!: () => void;
	const blocked = new Promise<void>(resolve => { release = resolve; });
	const timer = setTimeout(release, 300);
	let sawRunning = 0;
	try {
		await collect(options(async function* (req) {
			if (++turn === 1) { yield call("s1"); yield call("s2"); yield toolStop; return; }
			sawRunning = req.messages.filter(m => m.type === "tool_result" && m.content.includes("still running")).length;
			yield { type: "text", content: "Finished." }; yield stop;
		}, { toolRunner: { gate: async () => ({ approved: true }), isConcurrencySafe: () => true,
			exec: async () => { await blocked; return { content: "real" }; } } }));
		expect(sawRunning).toBe(0);
	} finally {
		clearTimeout(timer); release?.();
		if (previous === undefined) delete process.env.SVELKA_ASYNC_TOOL_GRACE_MS; else process.env.SVELKA_ASYNC_TOOL_GRACE_MS = previous;
	}
});

test("a denied safe call is gated once and keeps input order", async () => {
	let turn = 0;
	let gateCount = 0;
	const events = await collect(options(async function* () {
		if (++turn === 1) { yield call("no"); yield call("yes"); yield toolStop; }
		else { yield { type: "text", content: "Finished." }; yield stop; }
	}, { toolRunner: { gate: async c => { gateCount++; if (c.id === "no") return { approved: false, result: { content: "denied", isError: true } }; return { approved: true }; },
		isConcurrencySafe: () => true, exec: async () => ({ content: "real" }) } }));
	expect(gateCount).toBe(2);
	const results = events.filter(e => e.type === "tool_result");
	expect(results.map(e => e.toolResult?.toolCallId)).toEqual(["no", "yes"]);
	expect(results[0].toolResult?.isError).toBe(true);
});

test("a single denied safe call prompts once", async () => {
	let turn = 0;
	let gateCount = 0;
	const events = await collect(options(async function* () {
		if (++turn === 1) { yield call("no"); yield toolStop; }
		else { yield { type: "text", content: "Finished." }; yield stop; }
	}, { toolRunner: { gate: async () => { gateCount++; return { approved: false, result: { content: "denied", isError: true } }; },
		isConcurrencySafe: () => true, exec: async () => ({ content: "real" }) } }));
	expect(gateCount).toBe(1);
	expect(events.find(e => e.toolResult?.toolCallId === "no")?.toolResult?.isError).toBe(true);
});
