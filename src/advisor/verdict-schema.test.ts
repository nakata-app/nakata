import { describe, expect, test } from "bun:test";
import { parseVerdict, VERDICT_CLOSE, VERDICT_OPEN } from "./verdict-schema.ts";

function wrap(json: unknown): string {
	return `some preamble\n${VERDICT_OPEN}\n${JSON.stringify(json)}\n${VERDICT_CLOSE}\ntrailing`;
}

const valid = {
	checkpointId: "cp-1",
	verdict: "REVISE",
	confidence: 0.91,
	summary: "Tests do not cover the new branch.",
	findings: [
		{
			severity: "critical",
			title: "Missing coverage",
			evidence: "src/x.ts:42",
			recommendation: "Add a test for the null path.",
		},
	],
	recommendedNextAction: "Add the test, re-run.",
};

describe("parseVerdict", () => {
	test("parses a well-formed fenced verdict", () => {
		const r = parseVerdict(wrap(valid), "cp-1", "manual");
		expect(r.ok).toBe(true);
		if (r.ok) {
			expect(r.verdict.verdict).toBe("REVISE");
			expect(r.verdict.findings).toHaveLength(1);
			expect(r.verdict.provider).toBe("manual");
			expect(r.verdict.createdAt).toBeTruthy();
		}
	});

	test("accepts each of the four verdict kinds", () => {
		for (const kind of ["CONTINUE", "REVISE", "BLOCK", "NEEDS_CONTEXT"] as const) {
			const r = parseVerdict(wrap({ ...valid, verdict: kind }), "cp-1");
			expect(r.ok).toBe(true);
		}
	});

	test("clamps out-of-range confidence", () => {
		const r = parseVerdict(wrap({ ...valid, confidence: 5 }), "cp-1");
		expect(r.ok && r.verdict.confidence).toBe(1);
	});

	test("rejects when marker is missing", () => {
		const r = parseVerdict(JSON.stringify(valid), "cp-1");
		expect(r.ok).toBe(false);
	});

	test("rejects unterminated block", () => {
		const r = parseVerdict(`${VERDICT_OPEN}{"x":1}`, "cp-1");
		expect(r.ok).toBe(false);
	});

	test("rejects multiple verdict blocks", () => {
		const two = `${wrap(valid)}\n${wrap(valid)}`;
		const r = parseVerdict(two, "cp-1");
		expect(r.ok).toBe(false);
	});

	test("rejects invalid JSON body", () => {
		const r = parseVerdict(`${VERDICT_OPEN}\n{not json}\n${VERDICT_CLOSE}`, "cp-1");
		expect(r.ok).toBe(false);
	});

	test("rejects stale/mismatched checkpointId", () => {
		const r = parseVerdict(wrap(valid), "cp-DIFFERENT");
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.error).toMatch(/mismatch/);
	});

	test("rejects unknown verdict kind", () => {
		const r = parseVerdict(wrap({ ...valid, verdict: "MAYBE" }), "cp-1");
		expect(r.ok).toBe(false);
	});

	test("rejects missing summary", () => {
		const { summary, ...noSummary } = valid;
		const r = parseVerdict(wrap(noSummary), "cp-1");
		expect(r.ok).toBe(false);
	});

	test("rejects bad finding severity", () => {
		const r = parseVerdict(
			wrap({ ...valid, findings: [{ severity: "nope", title: "x" }] }),
			"cp-1",
		);
		expect(r.ok).toBe(false);
	});

	test("allows omitted findings (defaults to empty)", () => {
		const { findings, ...noFindings } = valid;
		const r = parseVerdict(wrap(noFindings), "cp-1");
		expect(r.ok && r.verdict.findings).toEqual([]);
	});
});
