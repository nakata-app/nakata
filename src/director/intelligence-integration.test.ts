import { expect, test } from "bun:test";
import { planSwarmIntelligence } from "../swarm/intelligence.ts";
import { evidencePrompt, parseWorkerEvidence } from "../swarm/evidence.ts";

test("director surfaces share one bounded fan-out policy", () => {
	const fleet = planSwarmIntelligence({ taskCount: 20, writeTaskCount: 0, requestedWorkers: 50, maxConcurrency: 8 });
	const workflow = planSwarmIntelligence({ taskCount: 20, writeTaskCount: 0, maxConcurrency: 3 });
	expect(fleet.workerCount).toBe(8);
	expect(workflow.workerCount).toBe(3);
});

test("director worker evidence is machine-checkable rather than confidence-only", () => {
	const prompt = evidencePrompt("ground findings");
	expect(prompt).toContain("SVELKA_EVIDENCE:");
	expect(parseWorkerEvidence("CONFIDENCE: 100\nFINDINGS: trust me")).toBeNull();
	expect(parseWorkerEvidence('SVELKA_EVIDENCE: {"summary":"ok","claims":[{"claim":"x","evidence":["src/x.ts:1"]}],"verification":["read"],"uncertainties":[]}')).not.toBeNull();
});
