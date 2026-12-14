import { expect, test } from "bun:test";
import { createToolOutputWriter, emitStreamJson, streamJsonFinalLine, TOOL_OUTPUT_CHUNK_CAP } from "./stream-json.ts";

test("stream-json emits one canonical result for done", async () => {
	const lines: string[] = [];
	const outcome = await emitStreamJson(
		(async function* () {
			yield { type: "done", stopReason: "end_turn" } as const;
			yield { type: "done", stopReason: "late_done" } as const;
		})(),
		"session-1",
		(line) => lines.push(line),
	);
	expect(outcome.exitCode).toBe(0);
	expect(lines.filter((line) => JSON.parse(line).type === "result")).toHaveLength(1);
	expect(JSON.parse(lines.at(-1)!).stop_reason).toBe("end_turn");
});

test("stream-json treats missing terminal event as an error", async () => {
	const lines: string[] = [];
	const outcome = await emitStreamJson(
		(async function* () {
			yield { type: "text", content: "partial" } as const;
		})(),
		"session-1",
		(line) => lines.push(line),
	);
	expect(outcome.exitCode).toBe(1);
	expect(outcome.error).toContain("canonical terminal event");
	expect(JSON.parse(lines.at(-1)!).is_error).toBe(true);
});

test("stream-json emits a steered line for a folded-in user message", async () => {
	const lines: string[] = [];
	await emitStreamJson(
		(async function* () {
			yield { type: "steered", content: "also check the tests" } as const;
			yield { type: "steered", content: "" } as const;
			yield { type: "done", stopReason: "end_turn" } as const;
		})(),
		"session-1",
		(line) => lines.push(line),
	);
	const steered = lines.map((line) => JSON.parse(line)).filter((line) => line.type === "steered");
	expect(steered).toEqual([{ type: "steered", content: "also check the tests" }]);
});

test("stream-json forwards tool_progress throttled per streaming call", async () => {
	const lines: string[] = [];
	let clock = 0;
	await emitStreamJson(
		(async function* () {
			for (const [t, chars] of [[0, 10], [100, 200], [300, 900], [320, 950]] as const) {
				clock = t;
				yield { type: "tool_progress", toolProgress: { name: "Write", chars, index: 0 } } as const;
			}
			yield { type: "done", stopReason: "end_turn" } as const;
		})(),
		"s",
		(line) => lines.push(line),
		{ now: () => clock },
	);
	const progress = lines.map((l) => JSON.parse(l)).filter((l) => l.type === "tool_progress");
	expect(progress.map((p) => p.chars)).toEqual([10, 900]);
	expect(progress[0]).toEqual({ type: "tool_progress", name: "Write", chars: 10, index: 0 });
});

test("tool output writer coalesces, redacts, caps and flushes before other lines", async () => {
	const lines: string[] = [];
	const writer = createToolOutputWriter((line) => lines.push(line), { intervalMs: 10_000 });
	writer.push("t1", "hello ");
	writer.push("t1", "world\n");
	writer.push("t1", "key=sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH\n");
	expect(lines).toHaveLength(0);
	await emitStreamJson(
		(async function* () {
			yield { type: "tool_result", toolResult: { toolCallId: "t1", content: "ok" } } as const;
			yield { type: "done", stopReason: "end_turn" } as const;
		})(),
		"s",
		(line) => lines.push(line),
		{ beforeLine: writer.flushAll },
	);
	const parsed = lines.map((l) => JSON.parse(l));
	expect(parsed.map((l) => l.type)).toEqual(["tool_output", "tool_result", "result"]);
	expect(parsed[0].chunk).toContain("hello world");
	expect(parsed[0].chunk).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
	writer.push("t2", "x".repeat(TOOL_OUTPUT_CHUNK_CAP * 3));
	writer.flushAll();
	expect(JSON.parse(lines.at(-1)!).chunk.length).toBe(TOOL_OUTPUT_CHUNK_CAP);
});

test("the deferred final result line keeps usage and context tokens", () => {
	const line = streamJsonFinalLine({
		sessionId: "s",
		isError: false,
		stopReason: "stop",
		terminalState: "success",
		usage: { inputTokens: 1200, outputTokens: 80 } as never,
		contextTokens: 5400,
	});
	expect(line).toMatchObject({ type: "result", session_id: "s", is_error: false, context_tokens: 5400, usage: { inputTokens: 1200 } });
	expect(streamJsonFinalLine({ sessionId: "s", isError: true }).context_tokens).toBe(null);
});
