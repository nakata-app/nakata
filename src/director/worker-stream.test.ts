import { describe, expect, test } from "bun:test";
import type { EngineEvent } from "../agent/engine.ts";
import { consumeWorkerStream, formatToolActivity, type ZeusProgressEvent } from "./worker-stream.ts";

async function* stream(...events: unknown[]): AsyncGenerator<EngineEvent> {
	for (const event of events) yield event as EngineEvent;
}
const text = (content: string) => ({ type: "text", content });
const thinking = (content: string) => ({ type: "thinking", content });
const toolCall = (name: string, input: Record<string, unknown>) => ({ type: "tool_call", toolCall: { id: "t", name, input } });
const done = (input: number, output: number) => ({ type: "done", usage: { input, output } });
const error = (message?: string) => ({ type: "error", error: message });

describe("consumeWorkerStream", () => {
	test("accumulates text and takes usage from the terminal done event", async () => {
		const result = await consumeWorkerStream(stream(text("a"), text("b"), done(120, 30)), { workerType: "w", task: "" });
		expect(result).toEqual({ text: "ab", usage: { input: 120, output: 30 }, errored: false, errorMsg: undefined });
	});

	test("relays every chunk with a zero window and coalesces inside a window", async () => {
		const every: ZeusProgressEvent[] = [];
		await consumeWorkerStream(stream(text("a"), thinking("t"), text("b")), {
			workerType: "w", task: "x", deltaWindowMs: 0, onProgress: (event) => every.push(event),
		});
		expect(every.map((event) => event.textDelta)).toEqual(["a", "t", "b"]);

		const windowed: ZeusProgressEvent[] = [];
		await consumeWorkerStream(stream(text("a"), text("b"), text("c")), {
			workerType: "w", task: "x", deltaWindowMs: 60_000, onProgress: (event) => windowed.push(event),
		});
		expect(windowed.map((event) => event.textDelta)).toEqual(["a"]);
	});

	test("reports tool activity through activityFor", async () => {
		const events: ZeusProgressEvent[] = [];
		await consumeWorkerStream(stream(toolCall("Grep", { pattern: "needle" })), {
			workerType: "w", task: "x", index: 2, total: 5, onProgress: (event) => events.push(event), activityFor: formatToolActivity,
		});
		expect(events).toEqual([{ phase: "running", index: 2, total: 5, workerType: "w", task: "x", activity: "grepping needle" }]);
	});

	test("mutes progress once aborted but keeps accumulating text for salvage", async () => {
		const ac = new AbortController();
		ac.abort();
		const events: ZeusProgressEvent[] = [];
		const result = await consumeWorkerStream(stream(text("tail"), toolCall("Bash", {})), {
			workerType: "w", task: "x", deltaWindowMs: 0, signal: ac.signal, onProgress: (event) => events.push(event),
		});
		expect(events).toEqual([]);
		expect(result.text).toBe("tail");
	});

	test("stopOnError stops at the first error and reports it once", async () => {
		const seen: (string | undefined)[] = [];
		const result = await consumeWorkerStream(stream(text("a"), error("quota"), text("late")), {
			workerType: "w", task: "", stopOnError: true, onError: (message) => seen.push(message),
		});
		expect(result).toMatchObject({ text: "a", errored: true, errorMsg: "quota" });
		expect(seen).toEqual(["quota"]);
	});

	test("without stopOnError the stream is drained past an error", async () => {
		const result = await consumeWorkerStream(stream(error("blip"), text("rest"), done(1, 2)), { workerType: "w", task: "" });
		expect(result).toEqual({ text: "rest", usage: { input: 1, output: 2 }, errored: true, errorMsg: "blip" });
	});

	test("onEvent runs for every event before it is handled", async () => {
		const types: string[] = [];
		await consumeWorkerStream(stream(text("a"), toolCall("Read", {}), done(0, 0)), {
			workerType: "w", task: "", onEvent: (event) => types.push(event.type),
		});
		expect(types).toEqual(["text", "tool_call", "done"]);
	});
});
