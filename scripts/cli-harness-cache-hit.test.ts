import { describe, expect, test } from "bun:test";
import { promptCacheHitRatio } from "./cli-harness.ts";

// Real numbers from cli-harness-results/2026-11-21T22-25-50-784Z (test-add).
// The old formula cache_read/(input+cache_read) reported 47% for this run.
const OLLAMA_TOTAL_INPUT = 101_064;
const OLLAMA_CACHE_READ = 90_752;

describe("harness cache-hit ratio", () => {
	test("OpenAI/Ollama shape: input already totals the prompt", () => {
		expect(promptCacheHitRatio(OLLAMA_TOTAL_INPUT, OLLAMA_CACHE_READ)).toBeCloseTo(
			0.898,
			3,
		);
	});

	test("Anthropic shape: input excludes cache reads, so they add up", () => {
		expect(promptCacheHitRatio(100, 9_900)).toBeCloseTo(0.99, 3);
	});

	test("explicit miss count wins over both shapes", () => {
		expect(promptCacheHitRatio(999_999, 100, 900)).toBeCloseTo(0.1, 3);
	});

	test("no cache signal at all stays n/a instead of 0/0", () => {
		expect(promptCacheHitRatio(0, 0)).toBeNull();
		expect(promptCacheHitRatio(0, 0, 0)).toBeNull();
	});

	test("claude CLI shape: input excludes cache reads even when cache < input", () => {
		// Real numbers from a claude-CLI run: guessing the shape per case gave 97% here
		// (and 587% on another case); the declared shape gives the true ratio.
		expect(promptCacheHitRatio(30_648, 29_824, 0, true)).toBeCloseTo(0.4932, 3);
		expect(promptCacheHitRatio(0, 500, 0, true)).toBe(1);
	});

	test("zero-token prompt with cache reads is a full hit", () => {
		expect(promptCacheHitRatio(0, 500)).toBe(1);
	});
});
