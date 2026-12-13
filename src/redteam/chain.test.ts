import { describe, expect, test } from "bun:test";
import { buildChains, CHAIN_TEMPLATES } from "./chain.ts";
import type { NormalizedFinding } from "./types.ts";

function mkFinding(ruleId: string, confirmed: boolean): NormalizedFinding {
	return {
		ruleId,
		title: "t",
		summary: "s",
		path: "/x",
		startLine: 1,
		evidence: "e",
		remediation: "r",
		severity: "high",
		confidence: "medium",
		findingId: `rtf_${ruleId}`,
		fingerprint: `fp_${ruleId}`,
		pluginId: "p",
		sources: ["p"],
		confirmed,
		confirmedBy: confirmed ? ["p"] : [],
	};
}

describe("finding chaining", () => {
	test("empty findings yield no chains", () => {
		expect(buildChains([])).toEqual([]);
	});

	test("confirmed upload + render-rce form the upload-to-rce chain", () => {
		const chains = buildChains([mkFinding("RT-P-012", true), mkFinding("RT-P-014", true)]);
		expect(chains).toHaveLength(1);
		expect(chains[0]).toMatchObject({
			chainId: "chain_upload-to-rce",
			name: "upload-to-rce",
			severity: "critical",
			cwe: "CWE-94",
		});
		expect(chains[0].steps.map((s) => s.ruleId)).toEqual(["RT-P-012", "RT-P-014"]);
		expect(chains[0].steps[0].findingId).toBe("rtf_RT-P-012");
		expect(chains[0].steps[0].role).toBe("upload");
	});

	test("a single confirmed step is not a chain", () => {
		expect(buildChains([mkFinding("RT-P-012", true)])).toEqual([]);
	});

	test("steps present but UNCONFIRMED never form a chain", () => {
		// Both rule ids present, neither confirmed -> no chain is invented.
		expect(buildChains([mkFinding("RT-P-012", false), mkFinding("RT-P-014", false)])).toEqual([]);
	});

	test("one confirmed + one unconfirmed step is not a chain", () => {
		expect(buildChains([mkFinding("RT-P-012", true), mkFinding("RT-P-014", false)])).toEqual([]);
	});

	test("every template has at least two steps", () => {
		for (const t of CHAIN_TEMPLATES) expect(t.steps.length).toBeGreaterThanOrEqual(2);
	});
});
