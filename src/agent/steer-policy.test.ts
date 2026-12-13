import { afterEach, describe, expect, test } from "bun:test";
import {
	EMPTY_POST_TOOL_NUDGE_LIMIT,
	SILENT_TOOL_THRESHOLD,
	STEER_CONTINUE,
	STEER_MISSING_ANSWER,
	steerBudgetOverride,
	steerProfileFor,
} from "./steer-policy.ts";

describe("steer policy", () => {
	const original = process.env.SVELKA_STEER_BUDGET;
	afterEach(() => {
		if (original === undefined) delete process.env.SVELKA_STEER_BUDGET;
		else process.env.SVELKA_STEER_BUDGET = original;
	});

	test("strong models get the tightest steering profile", () => {
		expect(steerProfileFor("anthropic/fable-5")).toEqual({ budget: 2, silentOff: true, emptyLimit: 1 });
		expect(steerProfileFor("openai/gpt-5.6-astra")).toEqual({ budget: 2, silentOff: true, emptyLimit: 1 });
	});

	test("weak and local models keep the full guard set", () => {
		expect(steerProfileFor("google/gemini-3-flash")).toEqual({ budget: 4, silentOff: false, emptyLimit: 2 });
		expect(steerProfileFor("groq/llama-3b")).toEqual({ budget: 4, silentOff: false, emptyLimit: 2 });
	});

	test("unknown ids fall back to the medium profile, case-insensitively", () => {
		expect(steerProfileFor("")).toEqual({ budget: 3, silentOff: false, emptyLimit: 2 });
		expect(steerProfileFor("vendor/MYSTERY-MODEL")).toEqual({ budget: 3, silentOff: false, emptyLimit: 2 });
	});

	test("SVELKA_STEER_BUDGET overrides the profile only when it is a valid count", () => {
		process.env.SVELKA_STEER_BUDGET = "0";
		expect(steerBudgetOverride()).toBe(0);
		process.env.SVELKA_STEER_BUDGET = "6";
		expect(steerBudgetOverride()).toBe(6);
		process.env.SVELKA_STEER_BUDGET = "nope";
		expect(steerBudgetOverride()).toBeUndefined();
		delete process.env.SVELKA_STEER_BUDGET;
		expect(steerBudgetOverride()).toBeUndefined();
	});

	test("guard thresholds have safe defaults and steering lines stay single-line", () => {
		expect(SILENT_TOOL_THRESHOLD).toBeGreaterThanOrEqual(0);
		expect(EMPTY_POST_TOOL_NUDGE_LIMIT).toBeGreaterThanOrEqual(1);
		expect(STEER_CONTINUE.startsWith("[system] ")).toBe(true);
		expect(STEER_MISSING_ANSWER.startsWith("[system] ")).toBe(true);
		expect(STEER_CONTINUE).not.toContain("\n");
	});
});
