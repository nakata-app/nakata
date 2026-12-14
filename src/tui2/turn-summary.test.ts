import { describe, expect, test } from "bun:test";
import { buildTurnSummary, turnSummaryLabel } from "./turn-summary.ts";

describe("turnSummaryLabel", () => {
	test("errored wins over everything", () => {
		expect(turnSummaryLabel("VERIFIED", true, true)).toEqual({ label: "Failed", tone: "error" });
	});

	test("not closed reads as Interrupted even without an outcome", () => {
		expect(turnSummaryLabel(undefined, false, false)).toEqual({ label: "Interrupted", tone: "error" });
	});

	test("maps terminal outcomes", () => {
		expect(turnSummaryLabel("VERIFIED", false, true)).toEqual({ label: "Completed", tone: "ok" });
		expect(turnSummaryLabel("FAILED", false, true)).toEqual({ label: "Failed", tone: "error" });
		expect(turnSummaryLabel("BLOCKED", false, true)).toEqual({ label: "Blocked", tone: "error" });
	});

	test("INCONCLUSIVE/unknown finish as a neutral Done", () => {
		expect(turnSummaryLabel("INCONCLUSIVE", false, true)).toEqual({ label: "Done", tone: "ok" });
		expect(turnSummaryLabel(undefined, false, true)).toEqual({ label: "Done", tone: "ok" });
	});
});

describe("buildTurnSummary", () => {
	test("clamps negative elapsed to zero and omits tokens when absent", () => {
		expect(buildTurnSummary({ outcome: "VERIFIED", errored: false, closed: true, elapsedMs: -5, tokens: undefined })).toEqual({
			label: "Completed",
			tone: "ok",
			elapsedMs: 0,
		});
	});

	test("carries tokens when present", () => {
		const summary = buildTurnSummary({
			outcome: "VERIFIED",
			errored: false,
			closed: true,
			elapsedMs: 1234,
			tokens: { input: 10, output: 20 },
		});
		expect(summary).toEqual({ label: "Completed", tone: "ok", elapsedMs: 1234, tokens: { input: 10, output: 20 } });
	});
});
