// Cross-check gate: confirmation needs independent sources AND evidence that
// belongs to the claimed finding. These tests pin both directions, because a
// too-strict gate silently drops real findings (false negative) and a too-loose
// one confirms carry evidence from another bug (false positive).

import { describe, expect, test } from "bun:test";
import { crossCheck, evidenceAlignsWithClaim } from "./verify.ts";
import type { NormalizedFinding, RawHit } from "./types.ts";

function hit(overrides: Partial<RawHit> = {}): RawHit {
	return {
		ruleId: "RT-SECRET-001",
		title: "Hardcoded secret",
		summary: "possible hardcoded secret on line 3",
		path: "snippet",
		startLine: 3,
		evidence: `const password = "hunter2-hunter2";`,
		remediation: "Move the secret to an env var.",
		severity: "high",
		confidence: "medium",
		...overrides,
	};
}

function finding(overrides: Partial<NormalizedFinding> = {}): NormalizedFinding {
	return {
		...hit(),
		findingId: "f1",
		fingerprint: "fp1",
		pluginId: "secret-pattern",
		sources: ["secret-pattern", "secret-confirm"],
		confirmed: false,
		confirmedBy: [],
		...overrides,
	};
}

describe("evidenceAlignsWithClaim", () => {
	test("accepts a raw code excerpt that shares no prose vocabulary with the claim", () => {
		// The real-world shape: the proof is the offending line itself.
		expect(evidenceAlignsWithClaim(hit())).toBe(true);
	});

	test("rejects a lone transport status as evidence", () => {
		expect(evidenceAlignsWithClaim(hit({ evidence: "HTTP 200" }))).toBe(false);
	});

	test("rejects evidence that points at a different endpoint than the claim", () => {
		const carried = hit({
			ruleId: "RT-P-SSTI",
			title: "Template injection",
			summary: "server-side template injection",
			path: "/search",
			evidence: `POST /upload returned 500 with stack trace in body`,
		});
		expect(evidenceAlignsWithClaim(carried)).toBe(false);
	});

	test("accepts evidence naming the claimed endpoint", () => {
		const aligned = hit({
			ruleId: "RT-P-SSTI",
			title: "Template injection",
			summary: "server-side template injection",
			path: "/search",
			evidence: `GET /search?q={{7*7}} rendered 49 in the response body`,
		});
		expect(evidenceAlignsWithClaim(aligned)).toBe(true);
	});
});

describe("crossCheck", () => {
	test("confirms a two-source finding whose evidence is a real excerpt", () => {
		const [checked] = crossCheck([finding()]);
		expect(checked.confirmed).toBe(true);
		expect(checked.confirmedBy.sort()).toEqual(["secret-confirm", "secret-pattern"]);
	});

	test("a single source is never confirmed", () => {
		const [checked] = crossCheck([finding({ sources: ["secret-pattern"] })]);
		expect(checked.confirmed).toBe(false);
		expect(checked.confirmedBy).toEqual([]);
	});

	test("two sources cannot confirm carry evidence from another target", () => {
		const [checked] = crossCheck([
			finding({
				ruleId: "RT-P-SSTI",
				title: "Template injection",
				summary: "server-side template injection",
				path: "/search",
				evidence: "POST /upload returned 500 with stack trace in body",
			}),
		]);
		expect(checked.confirmed).toBe(false);
	});
});
