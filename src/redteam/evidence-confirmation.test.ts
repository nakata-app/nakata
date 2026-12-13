import { describe, expect, test } from "bun:test";
import { EvidenceCollector, hasConcreteEvidence } from "./evidence.ts";
import { normalize } from "./normalize.ts";
import { crossCheck } from "./verify.ts";
import type { RawHit } from "./types.ts";

const hit = (evidence: string): RawHit => ({
	ruleId: "RT-P-TEST",
	title: "Observed issue",
	summary: "same observation",
	path: "/target",
	startLine: 200,
	evidence,
	remediation: "fix it",
	severity: "high",
	confidence: "high",
});

describe("redteam confirmation evidence gate", () => {
	test("a second plugin id without evidence cannot confirm a finding", () => {
		const collector = new EvidenceCollector();
		collector.add("probe-primary", hit("observed response body"));
		collector.add("probe-confirm", hit("   "));
		const [finding] = crossCheck(normalize(collector.list(), 10));
		expect(finding?.sources).toEqual(["probe-primary"]);
		expect(finding?.confirmed).toBe(false);
		expect(finding?.confirmedBy).toEqual([]);
	});

	test("two independently evidenced observations can confirm the fingerprint", () => {
		const collector = new EvidenceCollector();
		collector.add("probe-primary", hit("primary observation"));
		collector.add("probe-confirm", hit("independent confirmation"));
		const [finding] = crossCheck(normalize(collector.list(), 10));
		expect(finding?.sources).toEqual(["probe-primary", "probe-confirm"]);
		expect(finding?.confirmed).toBe(true);
		expect(finding?.confirmedBy).toEqual(["probe-primary", "probe-confirm"]);
	});

	test("a lone HTTP status is not concrete proof", () => {
		expect(hasConcreteEvidence("HTTP 200")).toBe(false);
		expect(hasConcreteEvidence("status=200")).toBe(false);
		expect(hasConcreteEvidence("attempt statuses: [401, 401, 401, 401]")).toBe(true);

		const collector = new EvidenceCollector();
		collector.add("probe-primary", hit("HTTP 200"));
		collector.add("probe-confirm", hit("response body marker=owned-lab-proof"));
		const [finding] = crossCheck(normalize(collector.list(), 10));
		expect(finding?.evidence).toBe("response body marker=owned-lab-proof");
		expect(finding?.sources).toEqual(["probe-confirm"]);
		expect(finding?.confirmed).toBe(false);
	});
});
