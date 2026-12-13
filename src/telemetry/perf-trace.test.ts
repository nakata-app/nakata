import { describe, expect, test } from "bun:test";
import { PerfTrace } from "./perf-trace.ts";
import type { PerfEventLike } from "./perf-types.ts";
import { formatPerfReport } from "./perf-format.ts";

// Drive the collector with a synthetic AgentEvent stream. We control wall time
// only loosely (real performance.now), so timing assertions use ordering/>=0
// rather than exact ms; counters are deterministic and asserted exactly.

function feed(trace: PerfTrace, events: PerfEventLike[]): void {
	trace.start();
	for (const ev of events) trace.observe(ev);
}

const tc = (name: string, id: string, input?: unknown): PerfEventLike => ({
	type: "tool_call",
	toolCall: { id, name, input },
});
const tr = (id: string, isError = false): PerfEventLike => ({
	type: "tool_result",
	toolResult: { toolCallId: id, content: "ok", isError },
});

describe("PerfTrace", () => {
	test("is zero-cost when disabled", () => {
		const trace = new PerfTrace(false);
		feed(trace, [{ type: "turn_started" }, tc("read", "r1", { path: "/a" })]);
		const r = trace.report();
		expect(r.roundTrips).toBe(0);
		expect(r.toolCalls).toBe(0);
	});

	test("counts round-trips, tool calls, and batches", () => {
		const trace = new PerfTrace(true);
		feed(trace, [
			{ type: "turn_started" },
			tc("read", "r1", { path: "/a" }),
			tr("r1"),
			tc("read", "r2", { path: "/b" }),
			tr("r2"),
			{ type: "turn_done" },
			{ type: "turn_started" },
			tc("edit", "e1", { path: "/a" }),
			tr("e1"),
			{ type: "turn_done" },
			{ type: "done", contextTokens: 12000 },
		]);
		const r = trace.report();
		expect(r.roundTrips).toBe(2);
		expect(r.toolCalls).toBe(3);
		expect(r.toolBatches).toBe(2);
		expect(r.edits).toBe(1);
	});

	test("detects parallel read batch (>=2 reads in one turn)", () => {
		const trace = new PerfTrace(true);
		feed(trace, [
			{ type: "turn_started" },
			tc("read", "r1", { path: "/a" }),
			tc("read", "r2", { path: "/b" }),
			tc("grep", "g1", { pattern: "x" }),
			tr("r1"),
			tr("r2"),
			tr("g1"),
			{ type: "turn_done" },
			{ type: "done" },
		]);
		const r = trace.report();
		expect(r.parallelBatches).toBe(1);
		expect(r.filesRead).toBe(2);
		expect(r.searchCalls).toBe(1);
	});

	test("counts duplicate reads of the same path", () => {
		const trace = new PerfTrace(true);
		feed(trace, [
			{ type: "turn_started" },
			tc("read", "r1", { path: "/same.ts" }),
			tr("r1"),
			{ type: "turn_done" },
			{ type: "turn_started" },
			tc("read", "r2", { path: "/same.ts" }),
			tr("r2"),
			{ type: "turn_done" },
			{ type: "done" },
		]);
		const r = trace.report();
		expect(r.filesRead).toBe(1);
		expect(r.duplicateReads).toBe(1);
	});

	test("classifies bash verify commands and records verify calls", () => {
		const trace = new PerfTrace(true);
		feed(trace, [
			{ type: "turn_started" },
			tc("bash", "b1", { command: "bun run typecheck" }),
			tr("b1"),
			tc("bash", "b2", { command: "echo hi" }),
			tr("b2"),
			{ type: "turn_done" },
			{ type: "done" },
		]);
		const r = trace.report();
		expect(r.verifyCalls).toBe(1);
	});

	test("tracks context growth from usage events", () => {
		const trace = new PerfTrace(true);
		feed(trace, [
			{ type: "turn_started" },
			{ type: "usage", contextTokens: 30000 },
			{ type: "turn_done" },
			{ type: "usage", contextTokens: 55000 },
			{ type: "done", contextTokens: 41000 },
		]);
		const r = trace.report();
		expect(r.initialContext).toBe(30000);
		expect(r.peakContext).toBe(55000);
		expect(r.lastContext).toBe(41000);
	});

	test("noteCacheHit increments only when enabled", () => {
		const on = new PerfTrace(true);
		on.start();
		on.noteCacheHit();
		on.noteCacheHit();
		expect(on.report().cacheHits).toBe(2);
		const off = new PerfTrace(false);
		off.noteCacheHit();
		expect(off.report().cacheHits).toBe(0);
	});

	test("wrap() passes every event through unchanged", async () => {
		const trace = new PerfTrace(true);
		const src = (async function* () {
			yield { type: "turn_started" } as PerfEventLike;
			yield tc("read", "r1", { path: "/a" });
			yield tr("r1");
			yield { type: "done" } as PerfEventLike;
		})();
		const out: string[] = [];
		for await (const ev of trace.wrap(src)) out.push(ev.type);
		expect(out).toEqual(["turn_started", "tool_call", "tool_result", "done"]);
		expect(trace.report().toolCalls).toBe(1);
	});

	test("matches PascalCase registry names and file_path arg (real CLI shape)", () => {
		// Mirrors the real stream: LS -> Read -> Edit -> Read, PascalCase names,
		// paths under `file_path`. Regression for the under-count bug where
		// lowercase-only sets missed Read/Edit and reported edits:0.
		const trace = new PerfTrace(true);
		feed(trace, [
			{ type: "turn_started" },
			tc("LS", "l1", { path: "." }),
			tr("l1"),
			{ type: "turn_done" },
			{ type: "turn_started" },
			tc("Read", "r1", { file_path: "/x/util.js" }),
			tr("r1"),
			{ type: "turn_done" },
			{ type: "turn_started" },
			tc("Edit", "e1", { file_path: "/x/util.js", old_string: "a", new_string: "b" }),
			tr("e1"),
			{ type: "turn_done" },
			{ type: "turn_started" },
			tc("Read", "r2", { file_path: "/x/util.js" }),
			tr("r2"),
			{ type: "turn_done" },
			{ type: "done" },
		]);
		const r = trace.report();
		expect(r.edits).toBe(1);
		expect(r.filesRead).toBe(1); // /x/util.js counted once
		expect(r.duplicateReads).toBe(1); // second Read of same path
		expect(r.searchCalls).toBe(1); // LS
		expect(r.timeToFirstEditMs).toBeGreaterThanOrEqual(0);
		expect(r.functionalCompletionMs).toBeGreaterThanOrEqual(0);
	});

	test("format renders the milestone PERFORMANCE block", () => {
		const trace = new PerfTrace(true);
		feed(trace, [
			{ type: "turn_started" },
			tc("read", "r1", { path: "/a" }),
			tr("r1"),
			tc("edit", "e1", { path: "/a" }),
			tr("e1"),
			{ type: "turn_done" },
			{ type: "done", contextTokens: 12000 },
		]);
		const text = formatPerfReport(trace.report(), trace.phases());
		expect(text).toContain("PERFORMANCE");
		expect(text).toContain("Model round-trips");
		expect(text).toContain("BOTTLENECK RANKING");
	});
});
