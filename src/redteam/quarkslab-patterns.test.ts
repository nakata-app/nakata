// Quarkslab desenleri (slicing/triage/escalation) regresyon testi.
// Not: unit test kuralı istisnası — yeni davranışın ta kendisi bu.

import { describe, expect, it } from "bun:test";
import { CampaignState, type ExperimentRecord, type Hypothesis } from "./campaign-state.ts";
import type { NormalizedFinding } from "./types.ts";

function hypothesis(id: string): Hypothesis {
	return {
		id,
		target: "/login",
		weakness: "auth bypass",
		rationale: "test",
		expectedObservation: "200 on forged token",
		confidence: 0.5,
		requiredCapability: "http",
		candidateTechniques: ["T-001"],
		attempts: 0,
		failures: 0,
		supportingEvidence: [],
		contradictoryEvidence: [],
		informationValue: 1,
		executionCost: 1,
		branchImportance: 1,
		status: "open",
	};
}

function experiment(hypothesisId: string, seq: number, result: ExperimentRecord["result"]): ExperimentRecord {
	return {
		experimentId: `E-${seq}`,
		agentId: "A-1",
		hypothesisId,
		techniqueId: "T-001",
		executionPlan: "plan",
		observation: "obs",
		evidence: [],
		verification: "none",
		decision: "recorded",
		timestamp: new Date().toISOString(),
		parentExperiment: null,
		result,
	};
}

function finding(findingId: string, ruleId: string, path: string, confirmed: boolean): NormalizedFinding {
	return {
		ruleId,
		title: "t",
		summary: "s",
		path,
		startLine: 1,
		evidence: "e",
		remediation: "r",
		severity: "high",
		confidence: "medium",
		findingId,
		fingerprint: `fp-${findingId}`,
		pluginId: "P",
		sources: ["P"],
		confirmed,
		confirmedBy: confirmed ? ["P"] : [],
	};
}

describe("escalation gate", () => {
	it("escalates after 3 consecutive EXECUTION_ERROR results", () => {
		const state = new CampaignState();
		state.addHypothesis(hypothesis("H-1"));
		expect(state.recordExperimentWithEscalation(experiment("H-1", 1, "EXECUTION_ERROR"))).toBeNull();
		expect(state.recordExperimentWithEscalation(experiment("H-1", 2, "EXECUTION_ERROR"))).toBeNull();
		const escalation = state.recordExperimentWithEscalation(experiment("H-1", 3, "EXECUTION_ERROR"));
		expect(escalation).not.toBeNull();
		expect(escalation?.reason).toContain("consecutive");
		expect(state.openEscalationList()).toHaveLength(1);
		expect(state.hypotheses.get("H-1")?.status).toBe("exhausted");
	});

	it("does not escalate when a HIT resets the streak", () => {
		const state = new CampaignState();
		state.addHypothesis(hypothesis("H-2"));
		expect(state.recordExperimentWithEscalation(experiment("H-2", 1, "EXECUTION_ERROR"))).toBeNull();
		expect(state.recordExperimentWithEscalation(experiment("H-2", 2, "INCONCLUSIVE"))).toBeNull();
		expect(state.recordExperimentWithEscalation(experiment("H-2", 3, "HIT"))).toBeNull();
		expect(state.openEscalationList()).toHaveLength(0);
		expect(state.hypotheses.get("H-2")?.status).toBe("open");
	});

	it("resolveEscalation reopens the hypothesis", () => {
		const state = new CampaignState();
		state.addHypothesis(hypothesis("H-3"));
		for (let i = 1; i <= 3; i++) {
			state.recordExperimentWithEscalation(experiment("H-3", i, "INCONCLUSIVE"));
		}
		state.resolveEscalation("H-3");
		expect(state.openEscalationList()).toHaveLength(0);
		expect(state.hypotheses.get("H-3")?.status).toBe("open");
	});
});

describe("triage clustering", () => {
	it("clusters findings by rule + normalized route", () => {
		const state = new CampaignState();
		const clusters = state.triageFindings([
			finding("F-1", "RT-P-004", "/api/users/12", true),
			finding("F-2", "RT-P-004", "/api/users/99", false),
			finding("F-3", "RT-P-010", "/admin", true),
		]);
		expect(clusters).toHaveLength(2);
		const sqli = clusters.find((c) => c.ruleId === "RT-P-004");
		expect(sqli?.findingIds).toHaveLength(2);
		expect(sqli?.confirmedCount).toBe(1);
		expect(sqli?.unconfirmedCount).toBe(1);
	});

	it("sorts confirmed-heavy clusters first", () => {
		const state = new CampaignState();
		const clusters = state.triageFindings([
			finding("F-1", "RT-P-010", "/admin", false),
			finding("F-2", "RT-P-004", "/api/users/1", true),
		]);
		expect(clusters[0]?.ruleId).toBe("RT-P-004");
	});
});

	describe("verdict carries escalations and triage", () => {
	it("buildVerdict includes open escalations and triage clusters", () => {
		const state = new CampaignState();
		state.addHypothesis(hypothesis("H-9"));
		for (let i = 1; i <= 3; i++) {
			state.recordExperimentWithEscalation(experiment("H-9", i, "EXECUTION_ERROR"));
		}
		const verdict = state.buildVerdict("run-1", "http://127.0.0.1:1", "PASS", [], [
			finding("F-1", "RT-P-004", "/api/users/1", true),
		]);
		expect(verdict.escalations).toHaveLength(1);
		expect(verdict.triage).toHaveLength(1);
		// Escalated hypothesis is NOT counted as refuted/no-finding.
		expect(verdict.noFinding).not.toContain("H-9");
		expect(verdict.verdict).toBe("INCONCLUSIVE: escalated hypotheses need human input");
	});

	it("escalation reason covers mixed EXECUTION_ERROR/INCONCLUSIVE series", () => {
		const state = new CampaignState();
		state.addHypothesis(hypothesis("H-10"));
		state.recordExperimentWithEscalation(experiment("H-10", 1, "EXECUTION_ERROR"));
		state.recordExperimentWithEscalation(experiment("H-10", 2, "INCONCLUSIVE"));
		const escalation = state.recordExperimentWithEscalation(experiment("H-10", 3, "EXECUTION_ERROR"));
		expect(escalation?.reason).toContain("EXECUTION_ERROR/INCONCLUSIVE");
	});
});
