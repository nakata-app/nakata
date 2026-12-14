import { describe, expect, test } from "bun:test";
import { effectiveMaxTokens } from "./index.ts";

describe("provider-specific output budgets", () => {
	test("deepseek-v4 family gets a higher floor (reasoning shares the budget)", () => {
		expect(effectiveMaxTokens("deepseek-v4-pro", 8192)).toBeGreaterThanOrEqual(16384);
		expect(effectiveMaxTokens("deepseek-flash", 8192)).toBeGreaterThanOrEqual(16384);
		expect(effectiveMaxTokens("ollama/deepseek-v4.1-flash", 8192)).toBeGreaterThanOrEqual(16384);
	});
	test("other providers keep the configured base", () => {
		expect(effectiveMaxTokens("gpt-5.6-sol", 8192)).toBe(8192);
		expect(effectiveMaxTokens("glm-5.2", 4096)).toBe(4096);
	});
	test("explicit SVELKA_MAX_TOKENS always wins", () => {
		process.env.SVELKA_MAX_TOKENS = "4000";
		try {
			expect(effectiveMaxTokens("deepseek-v4-pro", 4000)).toBe(4000);
		} finally {
			delete process.env.SVELKA_MAX_TOKENS;
		}
	});
});
