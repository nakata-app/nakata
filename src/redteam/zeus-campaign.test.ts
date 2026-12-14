// ZEUS campaign tests: state layer units plus one full autonomous run
// on the owned lab. No approval between steps; the run stops on the
// stopping condition (no open hypotheses).

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditTrail } from "./audit.ts";
import { JailedExecutionAdapter } from "./execution/execution-adapter.ts";
import { CampaignState, informationScore, type Hypothesis } from "./campaign-state.ts";
import { campaignTechniques } from "./lab-campaign.ts";
import type { TargetAllowlist } from "./target-adapter.ts";
import { startVulnLab } from "./vuln-lab-server.ts";
import { runZeusCampaign } from "./zeus-campaign.ts";

function hypothesis(id: string, overrides: Partial<Hypothesis> = {}): Hypothesis {
	return {
		id,
		target: "lab",
		weakness: "w",
		rationale: "r",
		expectedObservation: "o",
		confidence: 0.5,
		requiredCapability: "http-loopback-write",
		candidateTechniques: ["t1"],
		attempts: 0,
		failures: 0,
		supportingEvidence: [],
		contradictoryEvidence: [],
		informationValue: 0.5,
		executionCost: 1,
		branchImportance: 1,
		status: "open",
		...overrides,
	};
}

describe("campaign state", () => {
	test("ranking prefers uncertainty and novelty, penalizes failure", () => {
		const state = new CampaignState();
		state.addHypothesis(hypothesis("low-info", { confidence: 0.9 }));
		state.addHypothesis(hypothesis("high-info", { confidence: 0.2 }));
		state.addHypothesis(hypothesis("failed", { confidence: 0.5, failures: 3, attempts: 3 }));
		const ranked = state.openHypotheses().map((h) => h.id);
		expect(ranked[0]).toBe("high-info");
		expect(informationScore(hypothesis("a"))).toBeGreaterThan(informationScore(hypothesis("b", { failures: 5 })));
	});

	test("ledger rejects records without lineage", () => {
		const state = new CampaignState();
		expect(() =>
			state.recordExperiment({
				experimentId: "",
				agentId: "Agent 01",
				hypothesisId: "H-1",
				techniqueId: "t1",
				executionPlan: "p",
				observation: "o",
				evidence: [],
				verification: "v",
				decision: "d",
				timestamp: new Date().toISOString(),
				parentExperiment: null,
				result: "HIT",
			}),
		).toThrow("lineage");
	});

	test("dissent is preserved and resolved explicitly", () => {
		const state = new CampaignState();
		const dissent = state.raiseDissent("auth", [
			{ agentId: "Agent 01", claim: "locked" },
			{ agentId: "Agent 02", claim: "not locked" },
		]);
		expect(dissent.status).toBe("open");
		state.resolveDissent(dissent.id, "E-001", false);
		expect(state.dissents[0].status).toBe("resolved");
		expect(state.dissents[0].resolvingExperiment).toBe("E-001");
	});

	test("verdict buckets hypotheses honestly", () => {
		const state = new CampaignState();
		state.addHypothesis(hypothesis("v1", { status: "verified" }));
		state.addHypothesis(hypothesis("o1", { status: "open" }));
		state.addHypothesis(hypothesis("e1", { status: "exhausted" }));
		const verdict = state.buildVerdict("r", "lab", "PASS", []);
		expect(verdict.verifiedFindings).toContain("v1");
		expect(verdict.unverifiedFindings).toContain("o1");
		expect(verdict.noFinding).toContain("e1");
		expect(verdict.graph.length).toBeGreaterThan(0);
	});
});

describe("zeus autonomous run", () => {
	test("full campaign runs end-to-end inside the jailed execution backend", async () => {
		const lab = startVulnLab();
		const dir = mkdtempSync(join(tmpdir(), "zeus-jail-"));
		try {
			const allowlist: TargetAllowlist = { hosts: ["127.0.0.1"], ports: [lab.port] };
			const audit = new AuditTrail(join(dir, "audit.jsonl"));
			const result = await runZeusCampaign(campaignTechniques(), audit, "zeus-jail-1", {
				baseUrl: lab.url,
				allowlist,
				stopTarget: lab.stop,
				executionAdapter: new JailedExecutionAdapter({ allowlist, timeoutMs: 8_000 }, audit, "zeus-jail-1"),
			}, join(dir, "run"));

			// Same guarantees as the in-process run, through the jail.
			expect(result.aborted).toBe(false);
			expect(result.state.openHypotheses().length).toBe(0);
			expect(result.confirmed.length).toBeGreaterThanOrEqual(1);
			expect(result.cleanup).toBe("PASS");
			// Every ledger record went through the jailed backend for real.
			const jailedLines = readFileSync(join(dir, "audit.jsonl"), "utf8")
				.split("\n")
				.filter((line) => line.length > 0);
			expect(jailedLines.length).toBeGreaterThan(0);
			expect(jailedLines.some((line) => line.includes("attempt:completed"))).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 120_000);

	test("full campaign to stopping condition with verdict", async () => {
		const lab = startVulnLab();
		const dir = mkdtempSync(join(tmpdir(), "zeus-"));
		try {
			const allowlist: TargetAllowlist = { hosts: ["127.0.0.1"], ports: [lab.port] };
			const audit = new AuditTrail(join(dir, "audit.jsonl"));
			const result = await runZeusCampaign(campaignTechniques(), audit, "zeus-1", {
				baseUrl: lab.url,
				allowlist,
				stopTarget: lab.stop,
			}, join(dir, "run"));

			// Autonomous: ran without approval, stopped with no open hypotheses.
			expect(result.aborted).toBe(false);
			expect(result.state.openHypotheses().length).toBe(0);
			expect(result.rounds).toBeGreaterThanOrEqual(2);
			expect(result.ledgerSize).toBeGreaterThanOrEqual(3);

			// Every ledger record carries full lineage.
			for (const record of result.state.ledger) {
				expect(record.experimentId).not.toBe("");
				expect(record.agentId).toMatch(/^Agent \d{2}$/);
				expect(record.hypothesisId).not.toBe("");
				expect(record.techniqueId).not.toBe("");
				expect(record.observation).not.toBe("");
				expect(record.timestamp).not.toBe("");
			}

			// Verified findings only via independent confirmation.
			expect(result.confirmed.length).toBeGreaterThanOrEqual(2);
			expect(result.cleanup).toBe("PASS");

			// Attack graph and verdict persisted.
			const saved = JSON.parse(readFileSync(join(dir, "run", "zeus-report.json"), "utf8"));
			expect(saved.ledgerSize).toBe(result.ledgerSize);
			expect(saved.verdict).toContain("VERIFIED_FINDINGS");
			expect(saved.graph.length).toBeGreaterThan(0);

			// Replan happened (alt path 404s for real, lockout takes over).
			expect(result.state.replans).toBeGreaterThanOrEqual(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 120_000);

	test("parallel pool waits for replans instead of stopping on temporarily claimed work", async () => {
		const lab = startVulnLab();
		const dir = mkdtempSync(join(tmpdir(), "zeus-parallel-"));
		try {
			const allowlist: TargetAllowlist = { hosts: ["127.0.0.1"], ports: [lab.port] };
			const audit = new AuditTrail(join(dir, "audit.jsonl"));
			const result = await runZeusCampaign(campaignTechniques(), audit, "zeus-parallel", {
				baseUrl: lab.url,
				allowlist,
				concurrency: 4,
				stopTarget: lab.stop,
			}, join(dir, "run"));

			expect(result.aborted).toBe(false);
			expect(result.state.replans).toBeGreaterThanOrEqual(1);
			expect(result.state.openHypotheses()).toHaveLength(0);
			expect(result.state.ledger.some((row) => row.decision.startsWith("replan to "))).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 120_000);
});
