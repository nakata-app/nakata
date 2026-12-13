import { expect, test } from "bun:test";
import { swarmRunAggregates } from "./runtime.ts";
import type { SwarmTaskView } from "./runtime.ts";

function passEvidence(summary: string): string {
	return `ok\nSVELKA_EVIDENCE: {"summary":"${summary}","claims":[{"claim":"fixture checked","evidence":["src/fixture.ts:1"]}],"verification":["checked"],"uncertainties":[],"verdict":"pass"}`;
}

function failEvidence(summary: string): string {
	return `bad\nSVELKA_EVIDENCE: {"summary":"${summary}","claims":[],"verification":[],"uncertainties":["unverified"],"verdict":"fail"}`;
}

function row(title: string, status: string, result: string | null = null): SwarmTaskView {
	return { id: 1, title, status, result, error: null };
}

test("aggregates expose verification posture and recovery state", () => {
	const agg = swarmRunAggregates([
		row("Patch auth bypass", "done", passEvidence("patched")),
		row("Verify: Patch auth bypass", "done", passEvidence("verified")),
		row("Adversarial verify: Patch auth bypass", "done", failEvidence("bypass replayed")),
		row("Rename symbol", "failed", null),
		row("Ship notes", "pending", null),
		row("Flaky probe", "running", null),
	]);
	expect(agg.verification).toEqual({ verifiers: 2, adversarial: 1, passed: 1, failed: 1, missing: 0 });
	expect(agg.risk.highRisk).toEqual(["Patch auth bypass"]);
	expect(agg.byStatus).toEqual({ done: 3, failed: 1, pending: 1, running: 1, cancelled: 0 });
});

test("missing verifier evidence is counted, never assumed", () => {
	const agg = swarmRunAggregates([
		row("Write thing", "done", passEvidence("wrote")),
		row("Verify: Write thing", "done", "claimed done without a contract"),
		row("Verify: Other thing", "done", null),
	]);
	expect(agg.verification).toEqual({ verifiers: 2, adversarial: 0, passed: 0, failed: 0, missing: 2 });
	expect(agg.risk.highRisk).toEqual([]);
});

test("empty and read-only runs aggregate to zero without risk flags", () => {
	expect(swarmRunAggregates([]).verification).toEqual({ verifiers: 0, adversarial: 0, passed: 0, failed: 0, missing: 0 });
	const readOnly = swarmRunAggregates([row("Survey gallery layout", "done", passEvidence("surveyed"))]);
	expect(readOnly.risk.highRisk).toEqual([]);
	expect(readOnly.byStatus.done).toBe(1);
});
