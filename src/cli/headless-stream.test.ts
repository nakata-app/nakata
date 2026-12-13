import { describe, expect, test } from "bun:test";
import type { EngineEvent } from "../agent/engine.ts";
import { formatInputPreview, streamEvents } from "./headless-stream.ts";

async function* gen(items: EngineEvent[]): AsyncGenerator<EngineEvent> {
	for (const item of items) yield item;
}

describe("headless-stream", () => {
	test("formatInputPreview truncates payloads beyond 120 chars", () => {
		const short = formatInputPreview({ a: 1 });
		expect(short).toBe('{"a":1}');
		const long = formatInputPreview({ payload: "x".repeat(200) });
		expect(long.length).toBe(120);
		expect(long.endsWith("...")).toBe(true);
	});

	test("text mode strips bold markers, coalesces thinking, and separates turns cleanly", async () => {
		const stdout: string[] = [];
		const stderr: string[] = [];
		const res = await streamEvents(
			gen([
				{ type: "thinking", content: "step 1 " },
				{ type: "thinking", content: "step 2" },
				{ type: "text", content: "First **bold** line" },
				{ type: "turn_done" },
				{ type: "text", content: "Second turn" },
				{ type: "done", stopReason: "end_turn" },
			]),
			{
				json: false,
				streamJson: false,
				sessionId: "sess-1",
				providerType: "openai",
				model: "test-model",
				io: {
					stdout: (s) => stdout.push(s),
					stderr: (s) => stderr.push(s),
					env: {},
				},
			},
		);
		expect(res.exitCode).toBe(0);
		expect(stdout.join("")).toBe("First bold line\n\nSecond turn\n");
		const errText = stderr.join("");
		expect(errText).toContain("[thinking] step 1 step 2\n");
		expect(errText).toContain("[done] stop_reason=end_turn\n");
	});

	test("json mode with --json-schema selects the last valid JSON candidate", async () => {
		const res = await streamEvents(
			gen([
				{
					type: "text",
					content: 'Example: {"ok": "wrong"}\nFinal: {"ok": true, "count": 3}',
				},
				{ type: "done", stopReason: "end_turn" },
			]),
			{
				json: true,
				streamJson: false,
				sessionId: "sess-2",
				providerType: "openai",
				model: "test-model",
				jsonSchema: {
					type: "object",
					required: ["ok", "count"],
					properties: {
						ok: { type: "boolean" },
						count: { type: "number" },
					},
				},
				io: { stdout: () => {}, stderr: () => {}, env: {} },
			},
		);
		expect(res.exitCode).toBe(0);
		expect(res.jsonResult?.isError).toBe(false);
		expect(JSON.parse(res.jsonResult?.result ?? "{}")).toEqual({ ok: true, count: 3 });
	});

	test("exhausting event stream without done/error fails closed with exitCode 1", async () => {
		const stderr: string[] = [];
		const res = await streamEvents(
			gen([{ type: "text", content: "partial" }]),
			{
				json: true,
				streamJson: false,
				sessionId: "sess-3",
				providerType: "openai",
				model: "test-model",
				io: { stdout: () => {}, stderr: (s) => stderr.push(s), env: {} },
			},
		);
		expect(res.exitCode).toBe(1);
		expect(res.error).toContain("without a canonical terminal event");
		expect(res.jsonResult?.isError).toBe(true);
		expect(stderr.join("")).toContain("without a canonical terminal event");
	});
});
