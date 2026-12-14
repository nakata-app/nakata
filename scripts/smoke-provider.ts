#!/usr/bin/env bun

// Smoke test: the OpenAI/DeepSeek provider's stream chunk -> CompletionEvent
// mapping, the riskiest parsing surface (tool-call accumulation across chunks,
// invalid-JSON args, empty-choices skip, usage/done timing, mid-stream error).
// Hermetic: a mock client yields fabricated chunks, so no network / no API key.

import { OpenAIProvider, sanitizeToolPairing, toOpenAIMessages, toOpenAITool } from "../src/provider/openai.ts";
import type { CompletionEvent, CompletionRequest } from "../src/types/core.ts";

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

// Build a provider whose client yields the given chunks (then optionally throws).
function providerYielding(chunks: unknown[], throwAtEnd = false): OpenAIProvider {
	const p = new OpenAIProvider({ type: "openai", apiKey: "sk-test", baseUrl: "http://localhost:1", model: "test" });
	const mkStream = async function* () {
		for (const c of chunks) yield c;
		if (throwAtEnd) throw new Error("STREAM_BOOM");
	};
	const mockClient = { chat: { completions: { create: async () => mkStream() } } };
	(p as unknown as { client: unknown }).client = mockClient;
	return p;
}

// Build a provider whose stream yields optional chunks, then throws `err` so the
// complete() catch runs retryFieldsFromError(err) and the error event carries the
// real status / retryable / retry-after classification.
function providerThrowing(err: unknown, chunksBefore: unknown[] = []): OpenAIProvider {
	const p = new OpenAIProvider({ type: "openai", apiKey: "sk-test", baseUrl: "http://localhost:1", model: "test" });
	const mkStream = async function* () {
		for (const c of chunksBefore) yield c;
		throw err;
	};
	(p as unknown as { client: unknown }).client = { chat: { completions: { create: async () => mkStream() } } };
	return p;
}

async function collect(p: OpenAIProvider): Promise<CompletionEvent[]> {
	const req: CompletionRequest = { model: "test", systemPrompt: "", messages: [], tools: [], maxTokens: 100 };
	const out: CompletionEvent[] = [];
	for await (const e of p.complete(req)) out.push(e);
	return out;
}

// chunk builders (shapes the provider reads from the OpenAI SDK chunk type)
const textChunk = (s: string): unknown => ({ choices: [{ delta: { content: s } }] });
const reasoningChunk = (s: string): unknown => ({ choices: [{ delta: { reasoning_content: s } }] });
const finishChunk = (reason: string): unknown => ({ choices: [{ delta: {}, finish_reason: reason }] });
const usageChunk = (i: number, o: number): unknown => ({ usage: { prompt_tokens: i, completion_tokens: o }, choices: [] });
const tcChunk = (index: number, part: Record<string, unknown>): unknown => ({
	choices: [{ delta: { tool_calls: [{ index, ...part }] } }],
});

async function main(): Promise<void> {
	// ── text deltas + done + usage ─────────────────────────────────────────────
	{
		const ev = await collect(providerYielding([textChunk("Hel"), textChunk("lo"), finishChunk("stop"), usageChunk(5, 10)]));
		const text = ev.filter((e) => e.type === "text").map((e) => e.content).join("");
		const done = ev.find((e) => e.type === "done");
		check("text deltas concatenate", text === "Hello");
		check("exactly one done event", ev.filter((e) => e.type === "done").length === 1);
		check("done carries the stop reason", done?.stopReason === "stop");
		check("done carries usage (input/output)", done?.usage?.input === 5 && done?.usage?.output === 10);
	}

	// Tiny wire chunks must not become one engine event each. Passing thousands
	// of 1-10 byte events through every guard/generator/render layer creates a
	// large allocation high-water mark even though the final answer is small.
	{
		const chunks = Array.from({ length: 10_000 }, () => textChunk("x"));
		chunks.push(finishChunk("stop"));
		const ev = await collect(providerYielding(chunks));
		const textEvents = ev.filter((e) => e.type === "text");
		check(
			"tiny wire chunks are coalesced before the engine boundary",
			textEvents.length <= 4,
		);
		check(
			"coalescing preserves every streamed character",
			textEvents.map((e) => e.content).join("") === "x".repeat(10_000),
		);
	}

	// A provider can pause after a real delta. The latency cap must flush that
	// buffered text without waiting for another network chunk.
	{
		const p = new OpenAIProvider({ type: "openai", apiKey: "sk-test", baseUrl: "http://localhost:1", model: "test" });
		const mkStream = async function* () {
			yield textChunk("visible-before-stall");
			// 1s stall: the flush interval is 50ms, so a 500ms ceiling still proves
			// the text was flushed mid-stall, yet leaves room for a loaded machine
			// to fire the 50ms timer late (200ms against a 250ms stall was tight).
			await new Promise((resolve) => setTimeout(resolve, 1000));
			yield finishChunk("stop");
		};
		(p as unknown as { client: unknown }).client = { chat: { completions: { create: async () => mkStream() } } };
		const iterator = p.complete({ model: "test", systemPrompt: "", messages: [], tools: [], maxTokens: 100 });
		const started = Date.now();
		const first = await iterator.next();
		check(
			"coalesced text flushes during a silent provider stall",
			first.value?.type === "text" && first.value.content === "visible-before-stall" && Date.now() - started < 500,
		);
		await iterator.return(undefined);
	}

	// ── reasoning_content -> thinking ──────────────────────────────────────────
	{
		const ev = await collect(providerYielding([reasoningChunk("why"), textChunk("ans"), finishChunk("stop")]));
		const think = ev.find((e) => e.type === "thinking");
		check("reasoning_content maps to a thinking event", think?.content === "why");
		check("thinking precedes the answer text", ev.findIndex((e) => e.type === "thinking") < ev.findIndex((e) => e.type === "text"));
	}

	// ── tool call accumulated across chunks + JSON parse ───────────────────────
	{
		const ev = await collect(providerYielding([
			tcChunk(0, { id: "call_1", function: { name: "Read" } }),
			tcChunk(0, { function: { arguments: '{"file_path":' } }),
			tcChunk(0, { function: { arguments: '"x.ts"}' } }),
			finishChunk("tool_calls"),
		]));
		const tc = ev.find((e) => e.type === "tool_call");
		check("one tool_call event emitted at finish", ev.filter((e) => e.type === "tool_call").length === 1);
		check("tool_call id accumulated", tc?.toolCall?.id === "call_1");
		check("tool_call name accumulated", tc?.toolCall?.name === "Read");
		check("tool_call args parsed across chunks", (tc?.toolCall?.input as { file_path?: string })?.file_path === "x.ts");
	}

	// Tool arguments can be an entire Write/Edit payload delivered as thousands
	// of tiny SSE fragments. The provider must reject an explicitly bounded
	// payload before the process grows until Darwin jetsams it.
	{
		const previousLimit = process.env.SVELKA_MAX_TOOL_ARGUMENT_CHARS;
		process.env.SVELKA_MAX_TOOL_ARGUMENT_CHARS = "64";
		try {
			const oversized = `{"content":"${"x".repeat(80)}"}`;
			const ev = await collect(providerYielding([
				tcChunk(0, { id: "too_large", function: { name: "Write" } }),
				...Array.from(oversized, (fragment) =>
					tcChunk(0, { function: { arguments: fragment } }),
				),
				finishChunk("tool_calls"),
			]));
			const err = ev.find((e) => e.type === "error");
			check(
				"oversized streamed tool args fail before tool execution",
				err?.error?.includes("tool arguments exceeded 64 characters") === true &&
					ev.every((e) => e.type !== "tool_call"),
			);
			check("tool argument limit is non-retryable", err?.retryable === false);
		} finally {
			if (previousLimit === undefined) delete process.env.SVELKA_MAX_TOOL_ARGUMENT_CHARS;
			else process.env.SVELKA_MAX_TOOL_ARGUMENT_CHARS = previousLimit;
		}
	}

	// ── invalid tool args -> {} (no crash) ─────────────────────────────────────
	{
		const ev = await collect(providerYielding([
			tcChunk(0, { id: "c2", function: { name: "X", arguments: "not valid json" } }),
			finishChunk("tool_calls"),
		]));
		const tc = ev.find((e) => e.type === "tool_call");
		check("invalid tool args degrade to {}", tc !== undefined && Object.keys(tc.toolCall?.input ?? { x: 1 }).length === 0);
	}

	// ── two tool calls at different indices ────────────────────────────────────
	{
		const ev = await collect(providerYielding([
			tcChunk(0, { id: "a", function: { name: "Read", arguments: "{}" } }),
			tcChunk(1, { id: "b", function: { name: "Glob", arguments: "{}" } }),
			finishChunk("tool_calls"),
		]));
		check("two distinct tool calls both emitted", ev.filter((e) => e.type === "tool_call").length === 2);
	}

	// ── INCREMENTAL emission (A2): a tool call is emitted the moment a higher
	//    index begins, BEFORE finish_reason, not batched at the end. The args
	//    of the early-emitted call are FULLY assembled (sealed, never truncated
	//    mid-stream). The last call has no greater index, so it emits at finish.
	//    Pre-change (batched-at-finish) this FAILS: "EMIT a" came after finish.
	{
		const timeline: string[] = [];
		const p = new OpenAIProvider({ type: "openai", apiKey: "sk-test", baseUrl: "http://localhost:1", model: "test" });
		const mkStream = async function* () {
			yield tcChunk(0, { id: "a", function: { name: "Read" } });
			yield tcChunk(0, { function: { arguments: '{"file_path":' } });
			yield tcChunk(0, { function: { arguments: '"x.ts"}' } }); // idx0 args complete...
			yield tcChunk(1, { id: "b", function: { name: "Glob", arguments: "{}" } }); // ...idx1 begins -> seals idx0
			timeline.push("YIELD finish");
			yield finishChunk("tool_calls"); // seals idx1
		};
		(p as unknown as { client: unknown }).client = { chat: { completions: { create: async () => mkStream() } } };
		const tcs: CompletionEvent[] = [];
		for await (const e of p.complete({ model: "test", systemPrompt: "", messages: [], tools: [], maxTokens: 100 })) {
			if (e.type === "tool_call") {
				timeline.push(`EMIT ${e.toolCall?.id}`);
				tcs.push(e);
			}
		}
		const iA = timeline.indexOf("EMIT a");
		const iB = timeline.indexOf("EMIT b");
		const iFin = timeline.indexOf("YIELD finish");
		check("incremental: both tool calls emitted", tcs.length === 2);
		check("incremental: stream order preserved (a before b)", tcs[0]?.toolCall?.id === "a" && tcs[1]?.toolCall?.id === "b");
		check("incremental: idx0 emitted BEFORE finish chunk (not batched)", iA !== -1 && iFin !== -1 && iA < iFin);
		check("incremental: last call emitted AT finish (no greater index to seal it)", iB !== -1 && iB > iFin);
		check("incremental: early-emitted call has COMPLETE args (sealed, not truncated)", (tcs[0]?.toolCall?.input as { file_path?: string })?.file_path === "x.ts");
	}

	// ── SEAL SAFETY (A2 review fix): one chunk announces BOTH indices [0,1] before
	//    any args stream. A naive "higher index seen -> seal lower" would emit idx0
	//    with EMPTY args (truncated), dropping the arg fragments that arrive later.
	//    The "not touched this chunk" guard defers the seal, so both calls emit with
	//    COMPLETE args. Pre-fix this FAILS (idx0 input would be {}).
	{
		const multiChunk = (entries: Array<Record<string, unknown>>): unknown => ({
			choices: [{ delta: { tool_calls: entries } }],
		});
		const ev = await collect(providerYielding([
			multiChunk([
				{ index: 0, id: "a", function: { name: "Read" } },
				{ index: 1, id: "b", function: { name: "Glob" } },
			]), // both announced, NO args yet
			tcChunk(0, { function: { arguments: '{"file_path":"x.ts"}' } }), // idx0 args AFTER idx1 announced
			tcChunk(1, { function: { arguments: '{"pattern":"*.ts"}' } }), // idx1 args
			finishChunk("tool_calls"),
		]));
		const tcs = ev.filter((e) => e.type === "tool_call");
		check("seal-safety: both calls emitted exactly once", tcs.length === 2);
		check("seal-safety: stream order preserved (a, b)", tcs[0]?.toolCall?.id === "a" && tcs[1]?.toolCall?.id === "b");
		check("seal-safety: idx0 args NOT truncated despite early sibling announce", (tcs[0]?.toolCall?.input as { file_path?: string })?.file_path === "x.ts");
		check("seal-safety: idx1 args complete", (tcs[1]?.toolCall?.input as { pattern?: string })?.pattern === "*.ts");
	}

	// ── empty/missing choices are skipped (no crash) ───────────────────────────
	{
		const ev = await collect(providerYielding([{ choices: [] }, { choices: [{}] }, textChunk("ok"), finishChunk("stop")]));
		check("empty/missing choices skipped without crashing", ev.some((e) => e.type === "text" && e.content === "ok"));
		check("done still emitted after skipped chunks", ev.some((e) => e.type === "done"));
	}

	// ── usage-only trailing chunk emits done even without a finish_reason ──────
	{
		const ev = await collect(providerYielding([textChunk("x"), usageChunk(1, 2)]));
		const done = ev.find((e) => e.type === "done");
		check("usage without finish_reason still emits done", done !== undefined && done.usage?.input === 1);
	}

	// ── mid-stream error -> error event ────────────────────────────────────────
	{
		const ev = await collect(providerYielding([textChunk("partial")], true));
		const err = ev.find((e) => e.type === "error");
		check("partial text delivered before the error", ev.some((e) => e.type === "text" && e.content === "partial"));
		check("stream throw maps to an error event", err !== undefined && (err.error ?? "").includes("STREAM_BOOM"));
	}

	// ── exported request-side mapping ──────────────────────────────────────────
	{
		const t = toOpenAITool({ name: "Read", description: "d", parametersJsonSchema: { type: "object" } }) as {
			type: string;
			function: { name: string };
		};
		check("toOpenAITool wraps a tool as a function", t.type === "function" && t.function.name === "Read");
	}

	// ── tool_result is_error is surfaced to the model (OpenAI has no is_error) ──
	{
		const msgs = toOpenAIMessages([
			{ type: "tool_result", toolCallId: "t1", content: "boom", isError: true },
			{ type: "tool_result", toolCallId: "t2", content: "fine" },
		] as Parameters<typeof toOpenAIMessages>[0]) as { role: string; content: string }[];
		const errMsg = msgs.find((m) => m.role === "tool" && m.content.includes("boom"));
		const okMsg = msgs.find((m) => m.role === "tool" && m.content.includes("fine"));
		check("errored tool_result encodes an error marker for the model", Boolean(errMsg?.content.startsWith("[tool error]")));
		check("successful tool_result is left clean (no error marker)", okMsg?.content === "fine");
	}

	// ── tool_call + usage but NO finish_reason: the call must still be emitted,
	//    not silently dropped. A provider that sends a usage chunk without a truthy
	//    finish_reason would otherwise vanish the model's tool call, the engine
	//    sees no tool_call, ends the turn, and the tool never runs. Pre-fix this
	//    FAILS: zero tool_call events, only a done.
	{
		const ev = await collect(providerYielding([
			tcChunk(0, { id: "z", function: { name: "Read", arguments: '{"file_path":"a.ts"}' } }),
			usageChunk(3, 4),
		]));
		const tcs = ev.filter((e) => e.type === "tool_call");
		check("tool_call salvaged when usage arrives without finish_reason", tcs.length === 1 && tcs[0]?.toolCall?.id === "z");
		check("salvaged call keeps complete args", (tcs[0]?.toolCall?.input as { file_path?: string })?.file_path === "a.ts");
		check("done still emitted alongside the salvaged tool_call", ev.some((e) => e.type === "done"));
	}

	// ── non-contiguous tool-call indices (0 then 2, no 1): no phantom index is
	//    fabricated; exactly the two real calls emit, in ascending order.
	{
		const ev = await collect(providerYielding([
			tcChunk(0, { id: "a", function: { name: "Read", arguments: "{}" } }),
			tcChunk(2, { id: "c", function: { name: "Glob", arguments: "{}" } }),
			finishChunk("tool_calls"),
		]));
		const tcs = ev.filter((e) => e.type === "tool_call");
		check("index gap: exactly two tool_calls (no phantom index 1)", tcs.length === 2);
		check("index gap: real ids preserved in ascending order", tcs[0]?.toolCall?.id === "a" && tcs[1]?.toolCall?.id === "c");
	}

	// ── stream cut mid tool-call (no finish, no usage): the partial call is
	//    dropped (never executed with incomplete args) and NO spurious done fires.
	//    The retry layer turns the resulting empty stream into an error. Guards the
	//    salvage above from over-emitting on a genuinely truncated stream.
	{
		const ev = await collect(providerYielding([
			tcChunk(0, { id: "p", function: { name: "Read", arguments: '{"file_pa' } }),
		]));
		check("cut mid-call: partial tool_call not emitted", ev.filter((e) => e.type === "tool_call").length === 0);
		check("cut mid-call: no spurious done", ev.filter((e) => e.type === "done").length === 0);
	}

	// ── inline <think> reasoning split (MiniMax-M2 style) across chunk boundaries ──
	//    The <think>/</think> tags are split mid-tag across chunks; the splitter must
	//    route the wrapped text to `thinking` and leave the answer clean (no raw tags).
	{
		const ev = await collect(providerYielding([
			textChunk("<thi"),
			textChunk("nk>reason"),
			textChunk("ing here</thi"),
			textChunk("nk>Answer "),
			textChunk("text"),
			finishChunk("stop"),
		]));
		const text = ev.filter((e) => e.type === "text").map((e) => e.content).join("");
		const think = ev.filter((e) => e.type === "thinking").map((e) => e.content).join("");
		check("think-split: reasoning routed to thinking", think === "reasoning here");
		check("think-split: answer text is clean", text === "Answer text");
		check("think-split: no raw <think> tag leaks into text", !text.includes("<think") && !text.includes("</think"));
	}

	// Multiple <think> blocks in one stream: each routes to thinking, prose between
	// stays text.
	{
		const ev = await collect(providerYielding([
			textChunk("<think>a</think>X<think>b</think>Y"),
			finishChunk("stop"),
		]));
		const text = ev.filter((e) => e.type === "text").map((e) => e.content).join("");
		const think = ev.filter((e) => e.type === "thinking").map((e) => e.content).join("");
		check("think-split: multiple blocks each route to thinking", think === "ab");
		check("think-split: prose between blocks stays text", text === "XY");
	}

	// Unclosed <think> (model cut off mid-reasoning): everything after the open tag
	// is flushed as thinking, never leaked as the answer.
	{
		const ev = await collect(providerYielding([
			textChunk("answer<think>still reasoning"),
			finishChunk("stop"),
		]));
		const text = ev.filter((e) => e.type === "text").map((e) => e.content).join("");
		const think = ev.filter((e) => e.type === "thinking").map((e) => e.content).join("");
		check("think-split: text before an unclosed tag stays text", text === "answer");
		check("think-split: unclosed think body flushed as thinking", think === "still reasoning");
	}

	// A stray </think> with no opener is ordinary text (don't crash / don't swallow).
	{
		const ev = await collect(providerYielding([
			textChunk("just </think> a tag mention"),
			finishChunk("stop"),
		]));
		const text = ev.filter((e) => e.type === "text").map((e) => e.content).join("");
		check("think-split: stray close tag stays in text", text.includes("</think>"));
	}

	// Plain content without <think> tags must pass through unchanged (regression).
	{
		const ev = await collect(providerYielding([
			textChunk("just a "),
			textChunk("plain answer"),
			finishChunk("stop"),
		]));
		const text = ev.filter((e) => e.type === "text").map((e) => e.content).join("");
		check("think-split: plain content unchanged", text === "just a plain answer");
		check("think-split: no phantom thinking on plain content", ev.filter((e) => e.type === "thinking").length === 0);
	}

	// ── reasoning_effort wiring (hermetic, no network) ────────────────────────
	// These tests inspect the request body that reaches the mock client, confirming
	// reasoning_effort is set when expected and absent when it should be gated out.
	// Approach: replace create() with a spy that captures its first argument.
	// IMPORTANT: the request must use the provider's actual model id so the gate
	// (supportsReasoningEffort) evaluates against the real model, not "test".
	{
		// DeepSeek model with effort set: reasoning_effort must appear in the request.
		let capturedParams: Record<string, unknown> = {};
		const pDeep = new OpenAIProvider({
			type: "deepseek",
			apiKey: "sk-test",
			baseUrl: "http://localhost:1",
			model: "deepseek-v4-pro",
			reasoningEffort: "high",
		});
		const spyDeep = async (params: Record<string, unknown>) => {
			capturedParams = params;
			return (async function* () {
				yield textChunk("ok");
				yield finishChunk("stop");
			})();
		};
		(pDeep as unknown as { client: unknown }).client = { chat: { completions: { create: spyDeep } } };
		// Use the real model id in the request so the gate matches.
		const reqDeep: CompletionRequest = { model: "deepseek-v4-pro", systemPrompt: "", messages: [], tools: [], maxTokens: 100 };
		const outDeep: CompletionEvent[] = [];
		for await (const e of pDeep.complete(reqDeep)) outDeep.push(e);
		check("effort/deepseek: reasoning_effort reaches request body", capturedParams["reasoning_effort"] === "high");
	}
	{
		// gpt-5.6-luna uses the OpenAI-compatible route; its reasoning level must
		// not disappear merely because the model is not an o-series id.
		let capturedParams: Record<string, unknown> = {};
		const pGpt = new OpenAIProvider({
			type: "openai",
			apiKey: "sk-test",
			baseUrl: "http://localhost:1",
			model: "gpt-5.6-luna",
			reasoningEffort: "medium",
		});
		const spyGpt = async (params: Record<string, unknown>) => {
			capturedParams = params;
			return (async function* () {
				yield textChunk("ok");
				yield finishChunk("stop");
			})();
		};
		(pGpt as unknown as { client: unknown }).client = { chat: { completions: { create: spyGpt } } };
		const reqGpt: CompletionRequest = { model: "gpt-5.6-luna", systemPrompt: "", messages: [], tools: [], maxTokens: 100 };
		const outGpt: CompletionEvent[] = [];
		for await (const e of pGpt.complete(reqGpt)) outGpt.push(e);
		check("effort/gpt-5.6: reasoning_effort reaches request body", capturedParams["reasoning_effort"] === "medium");
	}
	{
		// GLM artik reasoning_effort destekliyor: supportsReasoningEffort
		// glm ile baslayan her modeli kapsar, kontrati
		// openai-glm-effort.test.ts kilitler (5.3 low/high/max, eski GLM
		// full set). Eski "gonderilmez"
		// beklentisi o ozellikten once kalmaydi: high oldugu gibi gider.
		let capturedParams: Record<string, unknown> = {};
		const pGlm = new OpenAIProvider({
			type: "glm",
			apiKey: "sk-test",
			baseUrl: "http://localhost:1",
			model: "glm-5.2",
			reasoningEffort: "high",
		});
		const spyGlm = async (params: Record<string, unknown>) => {
			capturedParams = params;
			return (async function* () {
				yield textChunk("ok");
				yield finishChunk("stop");
			})();
		};
		(pGlm as unknown as { client: unknown }).client = { chat: { completions: { create: spyGlm } } };
		const reqGlm: CompletionRequest = { model: "glm-5.2", systemPrompt: "", messages: [], tools: [], maxTokens: 100 };
		const outGlm: CompletionEvent[] = [];
		for await (const e of pGlm.complete(reqGlm)) outGlm.push(e);
		check("effort/glm: reasoning_effort reaches supported GLM model", capturedParams["reasoning_effort"] === "high");
	}
	{
		// No effort set: reasoning_effort must be absent for any model.
		let capturedParams: Record<string, unknown> = {};
		const pNoEffort = new OpenAIProvider({
			type: "deepseek",
			apiKey: "sk-test",
			baseUrl: "http://localhost:1",
			model: "deepseek-v4-pro",
		});
		const spyNo = async (params: Record<string, unknown>) => {
			capturedParams = params;
			return (async function* () {
				yield textChunk("ok");
				yield finishChunk("stop");
			})();
		};
		(pNoEffort as unknown as { client: unknown }).client = { chat: { completions: { create: spyNo } } };
		const reqNo: CompletionRequest = { model: "deepseek-v4-pro", systemPrompt: "", messages: [], tools: [], maxTokens: 100 };
		const outNo: CompletionEvent[] = [];
		for await (const e of pNoEffort.complete(reqNo)) outNo.push(e);
		check("effort/no-effort: reasoning_effort absent when not configured", !("reasoning_effort" in capturedParams));
	}
	{
		// Per-request override: request.reasoningEffort takes precedence over config.
		let capturedParams: Record<string, unknown> = {};
		const pOverride = new OpenAIProvider({
			type: "deepseek",
			apiKey: "sk-test",
			baseUrl: "http://localhost:1",
			model: "deepseek-v4-pro",
			reasoningEffort: "low",
		});
		const spyOverride = async (params: Record<string, unknown>) => {
			capturedParams = params;
			return (async function* () {
				yield textChunk("ok");
				yield finishChunk("stop");
			})();
		};
		(pOverride as unknown as { client: unknown }).client = { chat: { completions: { create: spyOverride } } };
		const req: CompletionRequest = {
			model: "deepseek-v4-pro",
			systemPrompt: "",
			messages: [],
			tools: [],
			maxTokens: 100,
			reasoningEffort: "max",
		};
		const out: CompletionEvent[] = [];
		for await (const e of pOverride.complete(req)) out.push(e);
		// DeepSeek accepts the "max" tier natively (84bf98fd removed the old
		// max->high flattening); the per-request override must still beat config.
		check("effort/override: per-request effort overrides config effort (max stays max on wire)", capturedParams["reasoning_effort"] === "max");
	}

	// ── request-body invariants (hermetic) ───────────────────────────────────────
	// Groq (and its 128-tool cap + "groq/" wire-prefix strip) was removed, so the
	// OpenAIProvider now sends the tool list and model id through untouched. Pin
	// that: no cap regardless of tool count, and the model id reaches the wire
	// exactly as routed.
	{
		const mkTools = (n: number, prefix: string): unknown[] =>
			Array.from({ length: n }, (_, i) => ({ name: `${prefix}${i}`, description: "d", parametersJsonSchema: { type: "object" } }));
		const runWith = async (model: string, tools: unknown[]): Promise<Record<string, unknown>> => {
			let captured: Record<string, unknown> = {};
			const p = new OpenAIProvider({ type: "openai", apiKey: "sk-test", baseUrl: "http://localhost:1", model });
			const spy = async (params: Record<string, unknown>) => {
				captured = params;
				return (async function* () { yield textChunk("ok"); yield finishChunk("stop"); })();
			};
			(p as unknown as { client: unknown }).client = { chat: { completions: { create: spy } } };
			const req = { model, systemPrompt: "", messages: [], tools, maxTokens: 100 } as CompletionRequest;
			for await (const _e of p.complete(req)) { /* drain */ }
			return captured;
		};

		// No provider-specific cap anymore: every tool passes through, even past 128.
		const all = await runWith("gpt-4o", mkTools(200, "builtin_"));
		check("no tool cap: all tools pass through unchanged", (all["tools"] as unknown[]).length === 200);

		// The model id reaches the wire exactly as routed (no prefix stripping).
		const wire = await runWith("gpt-4o", mkTools(2, "builtin_"));
		check("model id: reaches the wire unchanged", wire["model"] === "gpt-4o");
	}
	{
		// Anthropic provider: thinking block set for native Anthropic host.
		// Build a minimal AnthropicProvider and intercept the fetch call.
		const { AnthropicProvider: AP } = await import("../src/provider/anthropic.ts");
		const pAnthropic = new AP(
			{
				type: "anthropic",
				apiKey: "sk-ant-test",
				baseUrl: "https://api.anthropic.com",
				model: "claude-sonnet-4-6",
				reasoningEffort: "medium",
			},
			["claude-sonnet-4-6"],
		);
		let capturedBody: Record<string, unknown> = {};
		// Stub global fetch to capture request body without hitting the network.
		const origFetch = globalThis.fetch;
		(globalThis as unknown as { fetch: unknown }).fetch = async (_url: string, init: { body?: string }) => {
			capturedBody = JSON.parse(init?.body ?? "{}");
			// Return a minimal ok SSE response that signals message_stop immediately.
			const sseBody = 'data: {"type":"message_stop"}\n\n';
			return {
				ok: true,
				body: {
					getReader() {
						let sent = false;
						return {
							async read() {
								if (!sent) {
									sent = true;
									return { done: false, value: new TextEncoder().encode(sseBody) };
								}
								return { done: true, value: undefined };
							},
						};
					},
				},
				headers: { get: () => null },
				text: async () => "",
			};
		};
		try {
			const reqA: CompletionRequest = {
				model: "claude-sonnet-4-6",
				systemPrompt: "s",
				messages: [],
				tools: [],
				maxTokens: 100,
			};
			const evts: CompletionEvent[] = [];
			for await (const e of pAnthropic.complete(reqA)) evts.push(e);
			const thinking = capturedBody["thinking"] as { type?: string; budget_tokens?: number } | undefined;
			check("effort/anthropic: thinking block present for native host", thinking?.type === "enabled");
			check("effort/anthropic: budget_tokens matches medium (5000)", thinking?.budget_tokens === 5000);
		} finally {
			(globalThis as unknown as { fetch: unknown }).fetch = origFetch;
		}
	}
	{
		// Anthropic provider on MiniMax host: thinking block must NOT be sent.
		const { AnthropicProvider: AP } = await import("../src/provider/anthropic.ts");
		const pMinimax = new AP(
			{
				type: "minimax",
				apiKey: "mm-test",
				baseUrl: "https://api.minimax.io/anthropic",
				model: "MiniMax-M3",
				reasoningEffort: "high",
			},
			["MiniMax-M3"],
		);
		let capturedBody: Record<string, unknown> = {};
		const origFetch = globalThis.fetch;
		(globalThis as unknown as { fetch: unknown }).fetch = async (_url: string, init: { body?: string }) => {
			capturedBody = JSON.parse(init?.body ?? "{}");
			const sseBody = 'data: {"type":"message_stop"}\n\n';
			return {
				ok: true,
				body: {
					getReader() {
						let sent = false;
						return {
							async read() {
								if (!sent) {
									sent = true;
									return { done: false, value: new TextEncoder().encode(sseBody) };
								}
								return { done: true, value: undefined };
							},
						};
					},
				},
				headers: { get: () => null },
				text: async () => "",
			};
		};
		try {
			const reqM: CompletionRequest = {
				model: "MiniMax-M3",
				systemPrompt: "s",
				messages: [],
				tools: [],
				maxTokens: 100,
			};
			const evts: CompletionEvent[] = [];
			for await (const e of pMinimax.complete(reqM)) evts.push(e);
			check("effort/anthropic: thinking NOT sent to MiniMax host", !("thinking" in capturedBody));
		} finally {
			(globalThis as unknown as { fetch: unknown }).fetch = origFetch;
		}
	}

	// ── error classification: the catch maps a thrown error to a classified event ──
	//    The engine's retry layer reads error.retryable + error.retryAfterMs to decide
	//    backoff. A 429/5xx must classify retryable (Retry-After honored when present);
	//    a 4xx must NOT retry; a non-Error throw goes through String() with no status.
	//    Only a plain Error("STREAM_BOOM") was tested before, so none of these wire
	//    classification fields had ever been asserted.
	{
		// 429 with a Retry-After header -> retryable, header seconds converted to ms.
		const ev = await collect(providerThrowing(Object.assign(new Error("rate limited"), { status: 429, headers: { "retry-after": "2" } })));
		const err = ev.find((e) => e.type === "error");
		check("error 429 classifies retryable", err?.status === 429 && err?.retryable === true);
		check("error 429 converts Retry-After seconds to ms", err?.retryAfterMs === 2000);
	}
	{
		// 5xx without a Retry-After header -> retryable, retryAfterMs left unset.
		const ev = await collect(providerThrowing(Object.assign(new Error("upstream down"), { status: 503 })));
		const err = ev.find((e) => e.type === "error");
		check("error 5xx classifies retryable", err?.status === 503 && err?.retryable === true);
		check("error without a Retry-After header leaves retryAfterMs unset", err?.retryAfterMs === undefined);
	}
	{
		// 4xx (client error) must NOT be retried.
		const ev = await collect(providerThrowing(Object.assign(new Error("bad request"), { status: 400 })));
		const err = ev.find((e) => e.type === "error");
		check("error 4xx is not retryable", err?.status === 400 && err?.retryable === false);
	}
	{
		// A non-Error throw (a raw string) -> message via String(), no status, not retryable.
		const ev = await collect(providerThrowing("socket hang up"));
		const err = ev.find((e) => e.type === "error");
		check("non-Error throw stringifies to the error message", err?.error === "socket hang up");
		check("non-Error throw carries no status and is not retryable", err?.status === undefined && err?.retryable === false);
	}

	// ── tool args that PARSE but are not a JSON object degrade to {} ──────────────
	//    JSON.parse succeeds for an array / null / scalar so the catch never fires;
	//    the non-object guard (typeof === "object" && !== null && !Array.isArray) is
	//    what keeps each out. Passing an array or scalar through as the tool input
	//    would break schema validation downstream. Only the invalid-JSON (catch) arm
	//    was covered before; these exercise the three valid-JSON-but-not-object arms.
	{
		const arr = await collect(providerYielding([tcChunk(0, { id: "a", function: { name: "X", arguments: "[1,2,3]" } }), finishChunk("tool_calls")]));
		check("a JSON array as tool args degrades to {}", Object.keys(arr.find((e) => e.type === "tool_call")?.toolCall?.input ?? { x: 1 }).length === 0);

		const nul = await collect(providerYielding([tcChunk(0, { id: "b", function: { name: "X", arguments: "null" } }), finishChunk("tool_calls")]));
		check("a JSON null as tool args degrades to {}", Object.keys(nul.find((e) => e.type === "tool_call")?.toolCall?.input ?? { x: 1 }).length === 0);

		const num = await collect(providerYielding([tcChunk(0, { id: "c", function: { name: "X", arguments: "42" } }), finishChunk("tool_calls")]));
		check("a JSON scalar as tool args degrades to {}", Object.keys(num.find((e) => e.type === "tool_call")?.toolCall?.input ?? { x: 1 }).length === 0);
	}

	// ── completeSync: the non-streaming path compaction uses for its summary call ──
	//    It joins only `text` events (thinking is dropped) and re-throws a stream error
	//    instead of returning "" (which once masked the real cause as a misleading
	//    "empty summary"). The provider's completeSync had no direct coverage before.
	{
		const s = await providerYielding([textChunk("Hel"), textChunk("lo"), finishChunk("stop")]).completeSync({ model: "test", systemPrompt: "", messages: [], tools: [], maxTokens: 100 });
		check("completeSync concatenates text events into the full string", s === "Hello");
	}
	{
		// A <think> block routes to thinking, so the text-only join drops it.
		const s = await providerYielding([textChunk("<think>hidden</think>visible"), finishChunk("stop")]).completeSync({ model: "test", systemPrompt: "", messages: [], tools: [], maxTokens: 100 });
		check("completeSync drops reasoning (think body) from the returned text", s === "visible");
	}
	{
		// A stream error must throw, never silently return "".
		let threw = "";
		try {
			await providerYielding([], true).completeSync({ model: "test", systemPrompt: "", messages: [], tools: [], maxTokens: 100 });
		} catch (e) {
			threw = (e as Error).message;
		}
		check("completeSync re-throws a stream error (never returns silently)", threw.includes("STREAM_BOOM"));
	}

	// ── toOpenAIMessages: assistant + vision branches (only tool_result was covered) ──
	{
		// Assistant with empty content + tool calls: content must be null (OpenAI rejects
		// an empty-string content beside tool_calls); each call's input is JSON-stringified.
		const asst = toOpenAIMessages([
			{ type: "assistant", content: "", toolCalls: [{ id: "t1", name: "Read", input: { file_path: "a.ts" } }] },
		]) as Array<{ role: string; content: string | null; tool_calls?: Array<{ function: { arguments: string } }> }>;
		check("assistant empty content + tool calls sends content null (not '')", asst[0].content === null);
		check("assistant tool-call input is JSON-stringified into arguments", asst[0].tool_calls?.[0].function.arguments === '{"file_path":"a.ts"}');

		// User with images: a data-URI image_url part is built; the text part is kept only
		// when content is non-empty.
		const withText = toOpenAIMessages([
			{ type: "user", content: "look", images: [{ mediaType: "image/png", data: "B64" }] },
		]) as Array<{ content: Array<{ type: string; text?: string; image_url?: { url: string } }> }>;
		check("user image maps to a data-URI image_url part", withText[0].content.some((part) => part.type === "image_url" && part.image_url?.url === "data:image/png;base64,B64"));
		check("user content text part is kept alongside the image", withText[0].content.some((part) => part.type === "text" && part.text === "look"));

		const noText = toOpenAIMessages([
			{ type: "user", content: "", images: [{ mediaType: "image/jpeg", data: "X" }] },
		]) as Array<{ content: Array<{ type: string }> }>;
		check("user image with empty content omits the empty text part", noText[0].content.length === 1 && noText[0].content[0].type === "image_url");
	}

	// ── sanitizeToolPairing: crash-corrupted history must be made sendable, never
	//    left with an orphan tool_result or a dangling toolCall that 400s the whole
	//    request. This is the exact shape that bricked a live session: a user turn
	//    followed by a tool_result with no preceding assistant toolCalls.
	{
		type M = Parameters<typeof sanitizeToolPairing>[0];
		const ids = (ms: M) =>
			ms.map((m) => (m.type === "tool_result" ? `T:${m.toolCallId}` : m.type === "assistant" ? `A:${(m.toolCalls ?? []).map((t) => t.id).join("|")}` : m.type));

		// valid history is left untouched
		const valid: M = [
			{ type: "user", content: "hi" },
			{ type: "assistant", content: "", toolCalls: [{ id: "a", name: "Read", input: {} }] },
			{ type: "tool_result", toolCallId: "a", toolName: "Read", content: "ok" },
			{ type: "assistant", content: "done" },
		];
		check("sanitize: valid history unchanged", JSON.stringify(ids(sanitizeToolPairing(valid))) === JSON.stringify(ids(valid)));

		// the live-bug shape: user -> orphan tool_result (no preceding assistant toolCalls)
		const orphan: M = [
			{ type: "assistant", content: "text only" },
			{ type: "user", content: "ultra görsel üretiyor mu" },
			{ type: "tool_result", toolCallId: "call_orphan", toolName: "WebSearch", content: "search results" },
			{ type: "assistant", content: "answer" },
		];
		const so = sanitizeToolPairing(orphan);
		check("sanitize: orphan tool_result dropped", !so.some((m) => m.type === "tool_result"));
		check("sanitize: surrounding messages preserved", so.length === 3 && so[1].type === "user" && so[2].type === "assistant");

		// dangling toolCall with text content: strip the dead call, keep the text
		const danglingText: M = [
			{ type: "assistant", content: "I will search", toolCalls: [{ id: "x", name: "WebSearch", input: {} }] },
			{ type: "user", content: "never mind" },
		];
		const sdt = sanitizeToolPairing(danglingText);
		check("sanitize: dangling toolCall stripped, message kept", sdt.length === 2 && sdt[0].type === "assistant" && !(sdt[0] as { toolCalls?: unknown[] }).toolCalls);

		// dangling toolCall with NO content: drop the noise message entirely
		const danglingEmpty: M = [
			{ type: "assistant", content: "", toolCalls: [{ id: "y", name: "WebSearch", input: {} }] },
			{ type: "user", content: "stop" },
		];
		const sde = sanitizeToolPairing(danglingEmpty);
		check("sanitize: empty dangling assistant dropped", sde.length === 1 && sde[0].type === "user");

		// a provider interruption before the first token can leave an assistant
		// with neither content nor tool calls in an older persisted session.
		const structurallyEmpty: M = [
			{ type: "user", content: "start" },
			{ type: "assistant", content: "" },
			{ type: "user", content: "queued steering" },
		];
		const ses = sanitizeToolPairing(structurallyEmpty);
		check(
			"sanitize: structurally empty assistant dropped",
			ses.length === 2 && ses.every((m) => m.type === "user"),
		);

		// partial answer: a,b called but only a answered before a user turn -> keep a, drop b
		const partial: M = [
			{ type: "assistant", content: "", toolCalls: [{ id: "a", name: "Read", input: {} }, { id: "b", name: "Glob", input: {} }] },
			{ type: "tool_result", toolCallId: "a", toolName: "Read", content: "ok" },
			{ type: "user", content: "go on" },
		];
		const sp = sanitizeToolPairing(partial);
		const aMsg = sp.find((m) => m.type === "assistant") as { toolCalls?: { id: string }[] } | undefined;
		check("sanitize: answered call kept, unanswered sibling stripped", aMsg?.toolCalls?.length === 1 && aMsg.toolCalls[0].id === "a");

		// end-to-end: the bricked history converts to a request with no orphan role:tool
		const wire = toOpenAIMessages(sanitizeToolPairing(orphan)) as { role: string }[];
		check("sanitize: converted wire messages contain no orphan tool role", !wire.some((m) => m.role === "tool"));
	}

	console.error(`\nsmoke-provider: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
