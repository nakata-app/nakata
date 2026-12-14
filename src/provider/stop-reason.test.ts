import { describe, expect, test } from "bun:test";
import { normalizeStopReason, UNRECOGNIZED_STOP_REASON } from "./stop-reason.ts";

describe("normalizeStopReason", () => {
	test("known Anthropic and OpenAI protocol codes pass through unchanged", () => {
		for (const code of [
			"end_turn", "max_tokens", "stop_sequence", "tool_use", "pause_turn",
			"refusal", "model_context_window_exceeded",
			"stop", "length", "tool_calls", "function_call", "content_filter",
		]) {
			expect(normalizeStopReason(code)).toBe(code);
		}
	});

	test("the Turkish free text an upstream returned never reaches the operator", () => {
		const text = "model yanıtı zamanında tamamlanmadı - istek sonucu belirsiz";
		expect(normalizeStopReason(text)).toBe(UNRECOGNIZED_STOP_REASON);
	});

	test("any other free text, casing variant or non-string is replaced", () => {
		expect(normalizeStopReason("The request timed out")).toBe(UNRECOGNIZED_STOP_REASON);
		expect(normalizeStopReason("END_TURN")).toBe(UNRECOGNIZED_STOP_REASON);
		expect(normalizeStopReason(42)).toBe(UNRECOGNIZED_STOP_REASON);
		expect(normalizeStopReason({ reason: "stop" })).toBe(UNRECOGNIZED_STOP_REASON);
	});

	test("a provider that said nothing stays undefined", () => {
		expect(normalizeStopReason(undefined)).toBeUndefined();
		expect(normalizeStopReason(null)).toBeUndefined();
		expect(normalizeStopReason("")).toBeUndefined();
	});

	test("the replacement code is plain ASCII English", () => {
		expect(UNRECOGNIZED_STOP_REASON).toMatch(/^[a-z_]+$/);
	});
});
