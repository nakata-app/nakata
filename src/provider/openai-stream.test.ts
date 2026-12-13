import { describe, expect, test } from "bun:test";
import type { ChatCompletionChunkToolCallDelta } from "./openai-http.ts";
import {
	StreamEventCoalescer,
	type ThinkState,
	type ToolCallAccumulatorState,
	applyToolCallDeltas,
	createDsmlFilterState,
	filterDsmlChunk,
	flushDsmlFilter,
	flushRemainingToolCalls,
	mayStillBecomeTextToolMarkup,
	splitThinkContent,
	stripDsmlTags,
	toToolCall,
} from "./openai-stream.ts";
import { StreamingText } from "../utils/streaming-text.ts";

describe("splitThinkContent", () => {
	test("handles <think> and </think> split across chunk boundaries", () => {
		const state: ThinkState = { inside: false, carry: "" };
		const events = [
			...splitThinkContent("Hello <thi", state),
			...splitThinkContent("nk>inner ", state),
			...splitThinkContent("thought</thi", state),
			...splitThinkContent("nk> world", state),
		];
		expect(events).toEqual([
			{ type: "text", content: "Hello " },
			{ type: "thinking", content: "inner " },
			{ type: "thinking", content: "thought" },
			{ type: "text", content: " world" },
		]);
		expect(state.inside).toBe(false);
		expect(state.carry).toBe("");
	});

	test("holds partial tag tail until subsequent chunks decide", () => {
		const state: ThinkState = { inside: false, carry: "" };
		expect([...splitThinkContent("abc<th", state)]).toEqual([{ type: "text", content: "abc" }]);
		expect(state.carry).toBe("<th");
		expect([...splitThinkContent("is", state)]).toEqual([{ type: "text", content: "<this" }]);
		expect(state.carry).toBe("");
	});
});

describe("StreamEventCoalescer", () => {
	test("flushes first delta immediately, batches tiny follow-ups, and flushes on kind change", () => {
		const coalescer = new StreamEventCoalescer();
		expect(coalescer.queue({ type: "thinking", content: "A" }, 10)).toEqual([
			{ type: "thinking", content: "A" },
		]);
		// Second thinking delta within window is buffered until interval/size or kind switch.
		expect(coalescer.queue({ type: "thinking", content: "B" }, 20)).toEqual([]);
		expect(coalescer.hasPending()).toBe(true);
		expect(coalescer.flushRemainingWaitMs(20)).toBe(50);

		// Switching to text flushes pending thinking first, then immediately flushes first text delta.
		expect(coalescer.queue({ type: "text", content: "Hi" }, 25)).toEqual([
			{ type: "thinking", content: "B" },
			{ type: "text", content: "Hi" },
		]);
		// Second text delta waits, then flushes once 50ms interval elapses.
		expect(coalescer.queue({ type: "text", content: " there" }, 30)).toEqual([]);
		expect(coalescer.queue({ type: "text", content: "!" }, 85)).toEqual([
			{ type: "text", content: " there!" },
		]);
		expect(coalescer.hasPending()).toBe(false);
	});
});

describe("applyToolCallDeltas & toToolCall", () => {
	test("preserves Gemini thought_signature, enforces limit, and seals overtaken indices", () => {
		const state: ToolCallAccumulatorState = {
			toolCalls: new Map(),
			emitted: new Set(),
			maxIndexSeen: -1,
			lastToolProgressAt: 0,
		};
		const chunk1: Array<
			ChatCompletionChunkToolCallDelta & {
				extra_content?: { google?: { thought_signature?: string } };
			}
		> = [
			{
				index: 0,
				id: "call_0",
				function: { name: "Read", arguments: '{"path":"/tmp/a.ts"}' },
				extra_content: { google: { thought_signature: "sig-gemini-1" } },
			},
		];
		expect([...applyToolCallDeltas(chunk1, state, 1024, 200)]).toEqual([
			{ type: "tool_progress", toolProgress: { name: "Read", chars: 20, index: 0 } },
		]);

		// Index 1 arrives without touching index 0 -> index 0 seals immediately.
		const chunk2: ChatCompletionChunkToolCallDelta[] = [
			{
				index: 1,
				id: "call_1",
				function: { name: "Bash", arguments: '{"command":"ls"}' },
			},
		];
		expect([...applyToolCallDeltas(chunk2, state, 1024, 400)]).toEqual([
			{ type: "tool_progress", toolProgress: { name: "Bash", chars: 16, index: 1 } },
			{
				type: "tool_call",
				toolCall: {
					id: "call_0",
					name: "Read",
					input: { path: "/tmp/a.ts" },
					thoughtSignature: "sig-gemini-1",
				},
			},
		]);

		expect([...flushRemainingToolCalls(state)]).toEqual([
			{
				type: "tool_call",
				toolCall: {
					id: "call_1",
					name: "Bash",
					input: { command: "ls" },
				},
			},
		]);
	});

	test("marks invalid or non-object tool JSON with argsError and clears buffer", () => {
		const args = new StreamingText();
		args.append("[1,2,3]");
		const nonObj = toToolCall({ id: "c1", name: "Bash", args });
		expect(nonObj.argsError).toContain("arguments JSON is not an object");
		expect(nonObj.input).toEqual({});
		expect(args.value()).toBe("");

		const broken = new StreamingText();
		broken.append("{bad");
		const unparseable = toToolCall({ id: "c2", name: "Bash", args: broken });
		expect(unparseable.argsError).toContain("arguments JSON is unparseable");
	});

	test("detects text tool prelude candidates accurately", () => {
		expect(mayStillBecomeTextToolMarkup("<inv")).toBe(true);
		expect(mayStillBecomeTextToolMarkup("First para\n\n<invoke")).toBe(false);
	});
});

describe("DSML control-tag filter", () => {
	test("strips DeepSeek DSML closing tags leaked across mid-tag SSE chunks", () => {
		const state = createDsmlFilterState();
		const chunks = [
			"Ana fix geçti; kontrol senaryosunu doğru sırayla (panel görünürken) yeniden ",
			"kuruyorum.</｜DS",
			"ML｜ parameter>\n</｜",
			"DSML｜ invoke>\n",
			"</｜DSML｜ ",
			"calls>",
		];
		const emitted = chunks.map((c) => filterDsmlChunk(c, state)).join("") + flushDsmlFilter(state);
		expect(emitted).toBe(
			"Ana fix geçti; kontrol senaryosunu doğru sırayla (panel görünürken) yeniden kuruyorum.",
		);
	});

	test("strips ASCII/full-width DSML opening and closing tags without corrupting prose", () => {
		expect(stripDsmlTags('<｜DSML｜function_calls>\n<｜DSML｜invoke name="Read">Merhaba</｜DSML｜invoke>\n</｜DSML｜function_calls>')).toBe(
			"Merhaba",
		);
		expect(stripDsmlTags("Merhaba\n</|DSML| calls>\nDünya")).toBe("Merhaba\nDünya");
		expect(stripDsmlTags("kuruyorum.</｜DSML｜ calls>\nBaşlıyorum.")).toBe("kuruyorum.\nBaşlıyorum.");
		expect(stripDsmlTags("foo </｜DSML｜ calls> bar")).toBe("foo bar");
		expect(stripDsmlTags("DSML metni: <think>a < b</think> ve <div>ok</div>")).toBe(
			"DSML metni: <think>a < b</think> ve <div>ok</div>",
		);
	});

	test("flushes harmless incomplete '<' prefixes at stream end", () => {
		const state = createDsmlFilterState();
		const out =
			filterDsmlChunk("sonuç <", state) +
			filterDsmlChunk(" 10 and tail <", state) +
			flushDsmlFilter(state);
		expect(out).toBe("sonuç < 10 and tail <");
	});
});
