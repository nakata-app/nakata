import { describe, expect, test } from "bun:test";
import { TurnLatencyTrace } from "./turn-latency.ts";
import type { PerfEventLike } from "./perf-types.ts";
import { analyzeNecessity, formatTurnLatency } from "./turn-latency-format.ts";

const ts = (): PerfEventLike => ({ type: "turn_started" });
const txt = (): PerfEventLike => ({ type: "text", content: "hi" });
const think = (): PerfEventLike => ({ type: "thinking", content: "…" });
const call = (name = "Read"): PerfEventLike => ({ type: "tool_call", toolCall: { name } });
const done = (): PerfEventLike => ({ type: "turn_done" });
const usage = (input: number, output: number, cacheHit = 0): PerfEventLike => ({
	type: "usage",
	usage: { input, output, ...(cacheHit ? { cacheHit } : {}) } as PerfEventLike["usage"],
});

function feed(t: TurnLatencyTrace, evs: PerfEventLike[]): void {
	t.start();
	for (const e of evs) t.observe(e);
}

describe("TurnLatencyTrace", () => {
	test("disabled = no turns", () => {
		const t = new TurnLatencyTrace(false);
		feed(t, [ts(), call(), done()]);
		expect(t.all().length).toBe(0);
	});

	test("classifies a work turn (tool call, no text)", () => {
		const t = new TurnLatencyTrace(true);
		feed(t, [ts(), think(), call("Edit"), usage(1000, 20), done(), { type: "done" }]);
		const [turn] = t.all();
		expect(turn.calledTool).toBe(true);
		expect(turn.emittedText).toBe(false);
		expect(turn.kind).toBe("work");
		expect(turn.ttftMs).toBeGreaterThanOrEqual(0);
		expect(turn.totalMs).toBeGreaterThanOrEqual(turn.ttftMs);
	});

	test("reports cached tokens per turn, not as a run cumulative", () => {
		const t = new TurnLatencyTrace(true);
		feed(t, [
			ts(), txt(), usage(1000, 20, 300), done(),
			ts(), txt(), usage(2500, 30, 500), done(),
			{ type: "done" },
		]);
		const turns = t.all();
		expect(turns[0].inputTokens).toBe(1000);
		expect(turns[0].cachedTokens).toBe(300);
		expect(turns[1].inputTokens).toBe(1500);
		expect(turns[1].cachedTokens).toBe(500);
	});

	test("classifies text+work and text-only turns", () => {
		const t = new TurnLatencyTrace(true);
		feed(t, [
			ts(), txt(), call("Read"), done(), // text + work
			ts(), txt(), done(), // text only (trailing)
			{ type: "done" },
		]);
		const turns = t.all();
		expect(turns[0].kind).toBe("text+work");
		expect(turns[1].kind).toBe("text-only");
	});

	test("necessity analysis flags a trailing text-only turn", () => {
		const t = new TurnLatencyTrace(true);
		feed(t, [ts(), call("Edit"), done(), ts(), txt(), done(), { type: "done" }]);
		const nf = analyzeNecessity(t.all());
		expect(nf.lastTurnTextOnly).toBe(true);
		expect(nf.note).toContain("CANDIDATE for elimination");
	});

	test("necessity analysis clears when final turn did work", () => {
		const t = new TurnLatencyTrace(true);
		feed(t, [ts(), txt(), done(), ts(), call("Edit"), done(), { type: "done" }]);
		const nf = analyzeNecessity(t.all());
		expect(nf.lastTurnTextOnly).toBe(false);
		expect(nf.note).toContain("no trailing-turn waste");
	});

	test("format renders a per-turn table and a dominant-cost verdict", () => {
		const t = new TurnLatencyTrace(true);
		feed(t, [ts(), think(), call("Read"), done(), ts(), txt(), done(), { type: "done" }]);
		const out = formatTurnLatency(t.all());
		expect(out).toContain("PER-TURN PROVIDER LATENCY");
		expect(out).toContain("TTFT total");
		expect(out).toMatch(/DOMINANT: (TTFT|generation)/);
		expect(out).toContain("NECESSITY:");
	});
});
