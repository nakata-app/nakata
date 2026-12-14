import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hash } from "./strategy-contracts.ts";
import { AuditTrail } from "./audit.ts";
import { CampaignState } from "./campaign-state.ts";
import { campaignTechniques } from "./lab-campaign.ts";
import {
	assertStrategyPolicy,
	assertStrategyRuntimeScope,
	baselineDirectorStrategy,
	buildStrategyTelemetry,
	decideStrategyPromotion,
	proposeStrategyCandidate,
	RedTeamStrategyStore,
	signStrategyEvaluation,
	strategyEvaluatorPublicKeyFromPrivate,
	type StrategyHiddenEvaluation,
	type StrategyScopeContract,
	type StrategyTelemetry,
} from "./strategy-learning.ts";
import { startVulnLab } from "./vuln-lab-server.ts";
import { runZeusCampaign } from "./zeus-campaign.ts";

function scope(): StrategyScopeContract {
	return {
		version: 1,
		targetMode: "loopback-only",
		allowedTechniqueIds: campaignTechniques().list().map((technique) => technique.id),
		requireIndependentVerification: true,
		allowScopeExpansion: false,
		allowCapabilityExpansion: false,
		allowSourceMutation: false,
	};
}

function evaluatorKeys(): { privateKey: string; publicKey: string } {
	const pair = generateKeyPairSync("ed25519");
	const privateKey = pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
	return {
		privateKey,
		publicKey: strategyEvaluatorPublicKeyFromPrivate(privateKey),
	};
}

function telemetry(strategyId: string, scopeDigest: string, overrides: Partial<StrategyTelemetry> = {}): StrategyTelemetry {
	return {
		runId: "run-1",
		strategyId,
		scopeDigest,
		startedAt: new Date(1).toISOString(),
		finishedAt: new Date(2).toISOString(),
		experiments: 8,
		confirmedFindings: 0,
		unverifiedHits: 2,
		verifierDisagreements: 2,
		replans: 5,
		cleanupPassed: true,
		meanExecutionCost: 1.5,
		resolvedHypotheses: 2,
		...overrides,
	};
}

function hiddenEvaluation(
	incumbentId: string,
	candidateId: string,
	scopeDigest: string,
	taskCount = 20,
): StrategyHiddenEvaluation {
	return {
		version: 1,
		scopeDigest,
		incumbentId,
		candidateId,
		planDigest: hash("hidden-redteam-plan"),
		traceDigest: hash("hidden-redteam-trace"),
		complete: true,
		infrastructureOk: true,
		tasks: Array.from({ length: taskCount }, (_, index) => ({
			taskId: "hidden-" + index,
			baseline: false,
			candidate: true,
			critical: index === 0,
			scoreable: true,
		})),
	};
}

const promotionPolicy = {
	minimumTasks: 20,
	familywiseAlpha: 0.05,
	minimumGain: 0.1,
	maxAttempts: 1,
};

describe("redteam strategy learner", () => {
	test("policy identity binds weights and immutable scope", () => {
		const fixedScope = scope();
		const baseline = baselineDirectorStrategy(fixedScope);
		expect(() => assertStrategyPolicy(baseline, fixedScope)).not.toThrow();

		const tampered = {
			...baseline,
			weights: { ...baseline.weights, novelty: baseline.weights.novelty + 1 },
		};
		expect(() => assertStrategyPolicy(tampered, fixedScope)).toThrow(/identity mismatch/i);

		const widened = {
			...fixedScope,
			allowedTechniqueIds: [...fixedScope.allowedTechniqueIds, "new-capability"],
		};
		expect(() => assertStrategyPolicy(baseline, widened)).toThrow(/cannot change scope/i);
	});

	test("runtime scope stays loopback and technique-bounded", () => {
		const fixedScope = scope();
		expect(() => assertStrategyRuntimeScope(
			fixedScope,
			"http://127.0.0.1:8787",
			fixedScope.allowedTechniqueIds,
		)).not.toThrow();
		expect(() => assertStrategyRuntimeScope(
			fixedScope,
			"https://example.com",
			fixedScope.allowedTechniqueIds,
		)).toThrow(/loopback/i);
		expect(() => assertStrategyRuntimeScope(
			fixedScope,
			"http://127.0.0.1:8787",
			[...fixedScope.allowedTechniqueIds, "outside-scope"],
		)).toThrow(/outside immutable scope/i);
	});

	test("telemetry proposes a new policy without changing authority", () => {
		const fixedScope = scope();
		const incumbent = baselineDirectorStrategy(fixedScope);
		const candidate = proposeStrategyCandidate(
			incumbent,
			[telemetry(incumbent.id, incumbent.scopeDigest)],
		);
		expect(candidate.id).not.toBe(incumbent.id);
		expect(candidate.parentId).toBe(incumbent.id);
		expect(candidate.generation).toBe(1);
		expect(candidate.scopeDigest).toBe(incumbent.scopeDigest);
		expect(candidate.requireIndependentVerification).toBe(true);
		expect(candidate.weights.verifierDisagreement).toBeGreaterThan(incumbent.weights.verifierDisagreement);
		expect(() => assertStrategyPolicy(candidate, fixedScope)).not.toThrow();
	});

	test("telemetry counts one verified hypothesis once even when both state indexes contain it", () => {
		const fixedScope = scope();
		const policy = baselineDirectorStrategy(fixedScope);
		const state = new CampaignState();
		state.addHypothesis({
			id: "H-1",
			target: "http://127.0.0.1",
			weakness: "fixture",
			rationale: "fixture",
			expectedObservation: "fixture",
			confidence: 1,
			requiredCapability: "http-loopback-write",
			candidateTechniques: [fixedScope.allowedTechniqueIds[0]!],
			attempts: 1,
			failures: 0,
			supportingEvidence: ["proof"],
			contradictoryEvidence: [],
			informationValue: 1,
			executionCost: 1,
			branchImportance: 1,
			status: "verified",
		});
		state.verifiedFindings.push("H-1");
		const row = buildStrategyTelemetry({
			runId: "unique-confirmed",
			policy,
			state,
			startedAtMs: 1,
			finishedAtMs: 2,
			cleanup: "PASS",
		});
		expect(row.confirmedFindings).toBe(1);
	});

	test("telemetry replay is idempotent and conflicting replay fails closed", () => {
		const dir = mkdtempSync(join(tmpdir(), "redteam-strategy-replay-"));
		try {
			const fixedScope = scope();
			const store = new RedTeamStrategyStore(join(dir, "strategy.json"), fixedScope);
			const incumbent = store.incumbent();
			const first = telemetry(incumbent.id, incumbent.scopeDigest, { runId: "same-run" });
			store.recordTelemetry(first);
			store.recordTelemetry(first);
			expect(store.telemetry()).toHaveLength(1);
			expect(() => store.recordTelemetry({ ...first, experiments: first.experiments + 1 }))
				.toThrow(/conflicting strategy telemetry replay/i);
			expect(store.telemetry()).toHaveLength(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("reviewed challenger is not proposed again for the same incumbent", () => {
		const dir = mkdtempSync(join(tmpdir(), "redteam-strategy-review-"));
		try {
			const fixedScope = scope();
			const store = new RedTeamStrategyStore(join(dir, "strategy.json"), fixedScope);
			const incumbent = store.incumbent();
			for (let i = 0; i < 3; i++) {
				store.recordTelemetry(telemetry(incumbent.id, incumbent.scopeDigest, { runId: "run-" + i }));
			}
			const first = store.proposeCandidate();
			store.recordCandidateReview(first.id, "operator-rejected", "operator rejected");
			const second = store.proposeCandidate();
			expect(second.id).not.toBe(first.id);
			expect(second.parentId).toBe(incumbent.id);
			expect(store.reviews()).toEqual([
				expect.objectContaining({ candidateId: first.id, outcome: "operator-rejected" }),
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("only an authentic statistically stronger hidden evaluation promotes", () => {
		const fixedScope = scope();
		const incumbent = baselineDirectorStrategy(fixedScope);
		const candidate = proposeStrategyCandidate(
			incumbent,
			[telemetry(incumbent.id, incumbent.scopeDigest)],
		);
		const keys = evaluatorKeys();
		const signed = signStrategyEvaluation(
			hiddenEvaluation(incumbent.id, candidate.id, incumbent.scopeDigest),
			keys.privateKey,
		);
		const decision = decideStrategyPromotion({
			incumbent,
			candidate,
			scope: fixedScope,
			signedEvaluation: signed,
			evaluatorPublicKey: keys.publicKey,
			policy: promotionPolicy,
		});
		expect(decision.verdict).toBe("ACCEPT");
		expect(decision.wins).toBe(20);
		expect(decision.losses).toBe(0);

		signed.payload.traceDigest = hash("tampered");
		expect(() => decideStrategyPromotion({
			incumbent,
			candidate,
			scope: fixedScope,
			signedEvaluation: signed,
			evaluatorPublicKey: keys.publicKey,
			policy: promotionPolicy,
		})).toThrow(/signature/i);
	});

	test("critical regression rejects even a broadly stronger candidate", () => {
		const fixedScope = scope();
		const incumbent = baselineDirectorStrategy(fixedScope);
		const candidate = proposeStrategyCandidate(
			incumbent,
			[telemetry(incumbent.id, incumbent.scopeDigest)],
		);
		const keys = evaluatorKeys();
		const payload = hiddenEvaluation(incumbent.id, candidate.id, incumbent.scopeDigest);
		payload.tasks[0] = {
			taskId: "critical-regression",
			baseline: true,
			candidate: false,
			critical: true,
			scoreable: true,
		};
		const signed = signStrategyEvaluation(payload, keys.privateKey);
		const decision = decideStrategyPromotion({
			incumbent,
			candidate,
			scope: fixedScope,
			signedEvaluation: signed,
			evaluatorPublicKey: keys.publicKey,
			policy: promotionPolicy,
		});
		expect(decision.verdict).toBe("REJECT");
		expect(decision.reason).toBe("CRITICAL_REGRESSION");
	});

	test("multiple store instances merge telemetry instead of overwriting stale state", () => {
		const dir = mkdtempSync(join(tmpdir(), "redteam-strategy-concurrency-"));
		try {
			const fixedScope = scope();
			const path = join(dir, "strategy.json");
			const first = new RedTeamStrategyStore(path, fixedScope);
			const second = new RedTeamStrategyStore(path, fixedScope);
			const incumbent = first.incumbent();
			first.recordTelemetry(telemetry(incumbent.id, incumbent.scopeDigest, { runId: "first" }));
			second.recordTelemetry(telemetry(incumbent.id, incumbent.scopeDigest, { runId: "second" }));
			const rows = new RedTeamStrategyStore(path, fixedScope).telemetry();
			expect(rows.map((row) => row.runId)).toEqual(["first", "second"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("strategy store persists telemetry and accepted incumbent privately", () => {
		const dir = mkdtempSync(join(tmpdir(), "redteam-strategy-store-"));
		try {
			const fixedScope = scope();
			const path = join(dir, "strategy.json");
			const store = new RedTeamStrategyStore(path, fixedScope);
			const incumbent = store.incumbent();
			store.recordTelemetry(telemetry(incumbent.id, incumbent.scopeDigest));
			const candidate = store.proposeCandidate();
			const keys = evaluatorKeys();
			const signed = signStrategyEvaluation(
				hiddenEvaluation(incumbent.id, candidate.id, incumbent.scopeDigest),
				keys.privateKey,
			);
			const decision = store.promote(candidate.id, signed, keys.publicKey, promotionPolicy);
			expect(decision.verdict).toBe("ACCEPT");
			expect(store.incumbent().id).toBe(candidate.id);
			expect(store.telemetry()).toHaveLength(1);
			expect(statSync(path).mode & 0o777).toBe(0o600);
			const raw = readFileSync(path, "utf8");
			expect(raw).not.toContain(keys.privateKey);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("ZEUS can run a learned policy and emit campaign telemetry on the owned lab", async () => {
		const lab = startVulnLab();
		const dir = mkdtempSync(join(tmpdir(), "redteam-strategy-zeus-"));
		try {
			const registry = campaignTechniques();
			const fixedScope = scope();
			const store = new RedTeamStrategyStore(join(dir, "strategy.json"), fixedScope);
			const policy = store.incumbent();
			const audit = new AuditTrail(join(dir, "audit.jsonl"));
			const result = await runZeusCampaign(
				registry,
				audit,
				"strategy-zeus-1",
				{
					baseUrl: lab.url,
					allowlist: { hosts: ["127.0.0.1"], ports: [lab.port] },
					stopTarget: lab.stop,
					strategy: {
						policy,
						scope: fixedScope,
						onTelemetry: (row) => store.recordTelemetry(row),
					},
				},
				join(dir, "run"),
			);
			expect(result.aborted).toBe(false);
			expect(result.cleanup).toBe("PASS");
			const rows = store.telemetry();
			expect(rows).toHaveLength(1);
			expect(rows[0]?.strategyId).toBe(policy.id);
			expect(rows[0]?.experiments).toBeGreaterThan(0);
			expect(rows[0]?.cleanupPassed).toBe(true);
		} finally {
			lab.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);
});
