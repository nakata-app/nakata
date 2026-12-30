import { describe, expect, test } from "bun:test";
import { computeEvalMetrics } from "./eval-metrics.ts";

describe("computeEvalMetrics", () => {
	test("no tool calls yields zero ratio and zero tokens", () => {
		const m = computeEvalMetrics([], undefined);
		expect(m.repeatedToolRatio).toBe(0);
		expect(m.tokens).toBe(0);
		expect(m.userIntervention).toBe(0);
	});

	test("all-unique calls yield zero repeated ratio", () => {
		const m = computeEvalMetrics(
			["Read:a", "Bash:b", "Write:c"],
			{ input: 100, output: 50 },
		);
		expect(m.repeatedToolRatio).toBe(0);
		expect(m.tokens).toBe(150);
	});

	test("duplicate calls raise the repeated ratio", () => {
		const m = computeEvalMetrics(
			["Read:a", "Read:a", "Read:a", "Bash:b"],
			undefined,
		);
		// 4 calls, 2 unique -> 2 duplicates / 4 = 0.5
		expect(m.repeatedToolRatio).toBe(0.5);
		expect(m.toolCalls).toBe(4);
		expect(m.duplicateToolCalls).toBe(2);
	});

	test("tokens count cached input once", () => {
		const m = computeEvalMetrics(
			[],
			{ input: 10, output: 20, cacheHit: 5, cacheMiss: 3 },
		);
		expect(m.tokens).toBe(30);
	});
});

	test("cost uses the shared provider/model pricing path when available", () => {
		const m = computeEvalMetrics(
			[],
			{ input: 1_000_000, output: 1_000_000 },
			{ providerType: "deepseek", model: "deepseek-v4.1-flash" },
		);
		expect(m.costUsd).toBeCloseTo(1.5, 8);
	});
