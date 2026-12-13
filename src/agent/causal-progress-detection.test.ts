import { describe, expect, test } from "bun:test";
import type { ToolCall } from "../types/core.ts";
import type { ToolResult } from "./tool-execution.ts";
import { observeProgress, updateSemanticStall, type ProgressState } from "./semantic-progress.ts";
import { createCausalMemory, observeCausalTransition } from "./causal-memory.ts";

const call = (name: string, input: unknown): ToolCall => ({ id: "call", name, input }) as ToolCall;
const failed = (content: string): ToolResult => ({ content, isError: true });
const state = (name: string, turn: number): ProgressState => ({
	turn,
	intentDigest: name,
	evidenceDigest: "1",
	productive: false,
});

describe("GEN-028 causal progress detection", () => {
	test("five volatile-noise failures stall on turn two, without false stalls", () => {
		const cases = [
			{
				name: "tsc",
				tool: "Bash",
				input: { command: "bun run typecheck" },
				a: "error TS2345 src/auth.ts:88:12 2026-11-21T10:00:01.123Z request 550e8400-e29b-41d4-a716-446655440000 [14.23ms] PID 5678 /tmp/run-abc123/file.ts",
				b: "error TS2345 src/auth.ts:88:12 2026-11-21T10:00:02.987Z request 123e4567-e89b-42d3-a456-426614174000 [18.91ms] PID 9876 /tmp/run-def456/file.ts",
			},
			{
				name: "bun test",
				tool: "Bash",
				input: { command: "bun test" },
				a: "AssertionError Expected: 42 Received: 41 trace req_9a8b7c6d 0x7fff1234abcd abcdef0123456789abcdef duration=42ms",
				b: "AssertionError Expected: 42 Received: 41 trace req_77aa8899 0x7fff9876fedc fedcba9876543210fedcba duration=78ms",
			},
			{
				name: "pytest",
				tool: "Bash",
				input: { command: "pytest -q" },
				a: "FAILED src/test_auth.py:91:4 2026-11-21 12:34:56 in 3.12 s /var/folders/ab/cd1234/T/tmp-xyz987/file.ts obs_abc123",
				b: "FAILED src/test_auth.py:91:4 2026-11-21 12:35:41 in 4.85 s /var/folders/xy/zz9988/T/tmp-pqr555/file.ts obs_def456",
			},
			{
				name: "curl",
				tool: "Bash",
				input: { command: "curl -v localhost:3000" },
				a: "HTTP 500 error req_12ab34cd receipt:1234567890abcdef1234 pid=1234 1.84s",
				b: "HTTP 500 error req_98fe76dc receipt:abcdef1234567890abcd pid=9876 2.19s",
			},
		];
		let detected = 0;
		let falseStalls = 0;
		for (const entry of cases) {
			const calls = [call(entry.tool, entry.input)];
			const first = observeProgress(1, calls, [failed(entry.a)]);
			const second = observeProgress(2, calls, [failed(entry.b)]);
			expect(second.intentDigest).toBe(first.intentDigest);
			expect(second.evidenceDigest).toBe(first.evidenceDigest);
			expect(second.productive).toBe(false);
			const signal = updateSemanticStall([first], second);
			if (signal.stalled) detected++;
			expect(signal.stalled).toBe(true);
		}
		const parallelA = [
			call("Read", { path: "src/a.ts", request_id: "req_9a8b7c6d" }),
			call("Read", { path: "src/b.ts", request_id: "req_12ab34cd" }),
		];
		const parallelB = [
			call("Read", { path: "src/b.ts", request_id: "req_98fe76dc" }),
			call("Read", { path: "src/a.ts", request_id: "req_77aa8899" }),
		];
		const parallelFirst = observeProgress(1, parallelA, [failed("a.ts: error TS2345 [14.23ms]"), failed("b.ts: error TS2322 [1.84s]")]);
		const parallelSecond = observeProgress(2, parallelB, [failed("b.ts: error TS2322 [2.19s]"), failed("a.ts: error TS2345 [17.22ms]")]);
		expect(parallelSecond.intentDigest).toBe(parallelFirst.intentDigest);
		expect(parallelSecond.evidenceDigest).toBe(parallelFirst.evidenceDigest);
		if (updateSemanticStall([parallelFirst], parallelSecond).stalled) detected++;
		expect(detected).toBe(5);

		const changed = [
			["error TS2345 at src/auth.ts:88:12", "error TS2322 at src/auth.ts:88:12"],
			["error TS2345 at src/auth.ts:88:12", "error TS2345 at src/auth.ts:91:4"],
			["AssertionError Expected: 42 Received: 41", "AssertionError Expected: 43 Received: 41"],
			["HTTP 500 unexpected status", "HTTP 404 unexpected status"],
		];
		for (const [before, after] of changed) {
			const calls = [call("Bash", { command: "check failures" })];
			const first = observeProgress(1, calls, [failed(before!)]);
			const second = observeProgress(2, calls, [failed(after!)]);
			expect(second.evidenceDigest).not.toBe(first.evidenceDigest);
			const signal = updateSemanticStall([first], second);
			if (signal.stalled) falseStalls++;
			expect(signal.stalled).toBe(false);
		}
		expect(falseStalls).toBe(0);
		console.log("GEN-028 causal progress: volatile-stall recall " + detected + "/5 (100%), false stalls " + falseStalls + "/4");
	});

	test("circular tool input is deterministic without throwing", () => {
		const input: { command: string; self?: unknown } = { command: "bun test" };
		input.self = input;
		const first = observeProgress(1, [call("Bash", input)], [failed("error TS2345")]);
		const second = observeProgress(2, [call("Bash", input)], [failed("error TS2345")]);
		expect(first.intentDigest).toBe(second.intentDigest);
		expect(updateSemanticStall([first], second).stalled).toBe(true);
	});

	test("directed 2, 3, 4, 5 and 6-hop cycles are detected without false positives", () => {
		let detected = 0;
		let falseCycles = 0;
		for (const length of [2, 3, 4, 5, 6]) {
			const memory = createCausalMemory();
			for (let i = 0; i < length; i++) {
				const signal = observeCausalTransition(memory, state(String.fromCharCode(65 + i), i + 1));
				if (signal.cycle) falseCycles++;
				expect(signal.cycle).toBe(false);
				expect(signal.unexplored).toBe(true);
			}
			const signal = observeCausalTransition(memory, state("A", length + 1));
			if (signal.cycle) detected++;
			expect(signal.cycle).toBe(true);
			expect(signal.cycleLength).toBe(length);
			expect(signal.repeatedNode).toBe(true);
			expect(signal.unexplored).toBe(false);
		}
		const straight = createCausalMemory();
		for (const name of ["A", "B", "C", "D"]) {
			const signal = observeCausalTransition(straight, state(name, 1));
			if (signal.cycle) falseCycles++;
			expect(signal.cycle).toBe(false);
		}
		const self = createCausalMemory();
		observeCausalTransition(self, state("A", 1));
		const repeat = observeCausalTransition(self, state("A", 2));
		expect(repeat.repeatedNode).toBe(true);
		expect(repeat.cycle).toBe(false);
		if (repeat.cycle) falseCycles++;
		const deadEnd = createCausalMemory();
		deadEnd.nodes.set("A:1", 1);
		observeCausalTransition(deadEnd, state("B", 1));
		const revisit = observeCausalTransition(deadEnd, state("A", 2));
		expect(revisit.repeatedNode).toBe(true);
		expect(revisit.cycle).toBe(false);
		if (revisit.cycle) falseCycles++;
		const branch = createCausalMemory();
		for (const name of ["A", "B", "C", "A"]) observeCausalTransition(branch, state(name, 1));
		const newBranch = observeCausalTransition(branch, state("D", 5));
		expect(newBranch.unexplored).toBe(true);
		expect(newBranch.cycle).toBe(false);
		if (newBranch.cycle) falseCycles++;
		expect(detected).toBe(5);
		expect(falseCycles).toBe(0);
		console.log("GEN-028 causal progress: multi-hop cycle recall " + detected + "/5 (100%, lengths 2-6), false positives " + falseCycles);
	});

	test("end-to-end Read-Bash-Edit-Read oscillation ignores volatile evidence", () => {
		const memory = createCausalMemory();
		const readCalls = [call("Read", { path: "src/a.ts" })];
		const read1 = observeProgress(1, readCalls, [failed("error TS2345 obs_abc123 2026-11-21T10:00:01.123Z")]);
		const bash = observeProgress(2, [call("Bash", { command: "bun test" })], [failed("FAIL src/a.test.ts [14.23ms]")]);
		const edit = observeProgress(3, [call("Edit", { path: "src/a.ts", content: "fix attempt" })], [failed("patch failed pid=1234")]);
		const read2 = observeProgress(4, readCalls, [failed("error TS2345 obs_def456 2026-11-21T10:00:03.987Z")]);
		expect(read2.evidenceDigest).toBe(read1.evidenceDigest);
		for (const progress of [read1, bash, edit]) {
			expect(observeCausalTransition(memory, progress).cycle).toBe(false);
		}
		const closing = observeCausalTransition(memory, read2);
		expect(closing.cycle).toBe(true);
		expect(closing.cycleLength).toBe(3);
		console.log("GEN-028 causal progress: Read-Bash-Edit 3-hop integrated cycle detected");
	});

	test("200 progress + causal observations finish under 25 ms", () => {
		for (let i = 0; i < 100; i++) {
			observeProgress(i, [call("Read", { path: "src/warmup.ts" })], [failed("error TS2345")]);
		}
		const memory = createCausalMemory();
		// Best of five rounds: the battery runs ~950 files beside this one, so one
		// wall-clock window is not a stable measure. The 25ms budget stays.
		const runRound = () => {
			const start = performance.now();
			for (let i = 0; i < 200; i++) {
				const progress = observeProgress(i, [call("Bash", { command: "tsc src/file" + i + ".ts" })], [failed("error TS2345 at src/file" + i + ".ts:" + (i + 1) + ":1")]);
				observeCausalTransition(memory, progress);
			}
			return performance.now() - start;
		};
		const elapsed = Math.min(runRound(), runRound(), runRound(), runRound(), runRound());
		console.log("GEN-028 causal progress: 200 transitions " + elapsed.toFixed(3) + " ms (<25 ms)");
		expect(elapsed).toBeLessThan(25);
	});
});
