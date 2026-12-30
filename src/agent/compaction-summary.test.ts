import { afterEach, describe, expect, test } from "bun:test";
import type { ConversationMessage } from "../types/core.ts";
import {
	formatSummary,
	isFallbackSwitchableError,
	isModelSpecificError,
	prepareSummaryInputWith,
	resolveCompactInputBudget,
	resolveCompactTimeoutMs,
} from "./compaction-summary.ts";

const prevBudget = process.env.SVELKA_COMPACT_INPUT_BUDGET_TOKENS;
const prevTimeout = process.env.SVELKA_COMPACT_TIMEOUT_MS;

afterEach(() => {
	if (prevBudget === undefined) delete process.env.SVELKA_COMPACT_INPUT_BUDGET_TOKENS;
	else process.env.SVELKA_COMPACT_INPUT_BUDGET_TOKENS = prevBudget;
	if (prevTimeout === undefined) delete process.env.SVELKA_COMPACT_TIMEOUT_MS;
	else process.env.SVELKA_COMPACT_TIMEOUT_MS = prevTimeout;
});

describe("compaction-summary", () => {
	test("formatSummary strips multiple <analysis> blocks and unwraps complete or truncated <summary>", () => {
		const raw =
			"<analysis>draft 1</analysis>\n<analysis>draft 2</analysis>\n<summary>\n  Final point.\n</summary>";
		expect(formatSummary(raw)).toBe("Summary:\nFinal point.");

		const truncated = "<analysis>thinking</analysis>\n<summary>Partial body without close";
		expect(formatSummary(truncated)).toBe("Summary:\nPartial body without close");
	});

	test("isModelSpecificError rejects AbortError and matches retryable provider errors", () => {
		const abortErr = new Error("429 aborted");
		abortErr.name = "AbortError";
		expect(isModelSpecificError(abortErr)).toBe(false);
		expect(isModelSpecificError(new Error("HTTP 429 rate limit"))).toBe(true);
		expect(isModelSpecificError(new Error("context window exceeded"))).toBe(true);
		expect(isModelSpecificError(new Error("503 service overloaded"))).toBe(true);
		expect(isModelSpecificError(new Error("ENOENT missing file"))).toBe(false);

		expect(isFallbackSwitchableError(abortErr)).toBe(false);
		expect(isFallbackSwitchableError(new Error("ECONNREFUSED: Unable to connect"))).toBe(true);
		expect(isFallbackSwitchableError(Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" }))).toBe(true);
		expect(isFallbackSwitchableError(new Error("401 unauthorized"))).toBe(true);
		expect(isFallbackSwitchableError(new Error("boom"))).toBe(false);
	});

	test("resolveCompactInputBudget and resolveCompactTimeoutMs honor explicit overrides, env, and adaptive bounds", () => {
		delete process.env.SVELKA_COMPACT_INPUT_BUDGET_TOKENS;
		delete process.env.SVELKA_COMPACT_TIMEOUT_MS;

		expect(resolveCompactInputBudget(() => 100_000, { summaryBudgetTokens: 12_345.9 })).toBe(12_345);
		process.env.SVELKA_COMPACT_INPUT_BUDGET_TOKENS = "15000";
		expect(resolveCompactInputBudget(() => 100_000)).toBe(15_000);
		delete process.env.SVELKA_COMPACT_INPUT_BUDGET_TOKENS;
		// Adaptive fallback: clamped to [8_000, 72_000].
		expect(resolveCompactInputBudget(() => 4_000)).toBe(8_000);
		expect(resolveCompactInputBudget(() => 200_000)).toBe(72_000);

		expect(resolveCompactTimeoutMs(2500.7)).toBe(2500);
		process.env.SVELKA_COMPACT_TIMEOUT_MS = "9000";
		expect(resolveCompactTimeoutMs()).toBe(9000);
	});

	test("prepareSummaryInputWith falls back to newest fitting tail when fitBudget throws", () => {
		const old: ConversationMessage[] = [
			{ type: "user", content: "old ".repeat(2_000), images: [{ data: "abc", mediaType: "image/png" }] },
			{ type: "assistant", content: "recent answer", thinking: "secret reasoning" },
		];
		const req: ConversationMessage = { type: "user", content: "Summarize." };

		const result = prepareSummaryInputWith(
			old,
			req,
			{
				fitBudget: () => {
					throw new Error("cannot fit");
				},
				resolveThreshold: () => 50_000,
			},
			{ summaryBudgetTokens: 2_000 },
		);

		expect(result.at(-1)).toBe(req);
		expect(result.some((m) => m.type === "assistant" && m.thinking !== undefined)).toBe(false);
		expect(result.some((m) => m.type === "user" && (m.images?.length ?? 0) > 0)).toBe(false);
		expect(result.length).toBe(2);
	});
});
