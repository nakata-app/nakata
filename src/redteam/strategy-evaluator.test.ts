import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { campaignTechniques } from "./lab-campaign.ts";
import {
	RedTeamStrategyStore,
	type StrategyScopeContract,
	type StrategyTelemetry,
} from "./strategy-learning.ts";
import {
	approvePendingStrategyCandidate,
	ensureStrategyEvaluatorKeys,
	evaluatePendingStrategyCandidate,
	rejectPendingStrategyCandidate,
} from "./strategy-evaluator.ts";

const EVALUATOR_HOME = "SVELKA_REDTEAM_STRATEGY_EVALUATOR_HOME";

afterEach(() => {
	delete process.env[EVALUATOR_HOME];
});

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

function row(strategyId: string, scopeDigest: string, n: number): StrategyTelemetry {
	return {
		runId: "campaign-" + n,
		strategyId,
		scopeDigest,
		startedAt: new Date(n * 10).toISOString(),
		finishedAt: new Date(n * 10 + 1).toISOString(),
		experiments: 6,
		confirmedFindings: n % 2,
		unverifiedHits: 2,
		verifierDisagreements: 2,
		replans: 4,
		cleanupPassed: true,
		meanExecutionCost: 1.25,
		resolvedHypotheses: 2,
	};
}

describe("redteam hidden strategy evaluator", () => {
	test("does not create a candidate before the telemetry floor", () => {
		const dir = mkdtempSync(join(tmpdir(), "strategy-eval-floor-"));
		process.env[EVALUATOR_HOME] = join(dir, "keys");
		try {
			const store = new RedTeamStrategyStore(join(dir, ".svelka", "redteam", "strategy.json"), scope());
			const incumbent = store.incumbent();
			for (let i = 0; i < 2; i++) store.recordTelemetry(row(incumbent.id, incumbent.scopeDigest, i));
			const pending = evaluatePendingStrategyCandidate(dir, store);
			expect(pending.status).toBe("insufficient-telemetry");
			expect(pending.telemetryCount).toBe(2);
			expect(existsSync(join(dir, ".svelka", "redteam", "strategy-pending.json"))).toBe(false);
			expect(store.incumbent().id).toBe(incumbent.id);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("hidden evaluation is signed and remains pending until operator approval", () => {
		const dir = mkdtempSync(join(tmpdir(), "strategy-eval-pending-"));
		process.env[EVALUATOR_HOME] = join(dir, "keys");
		try {
			const store = new RedTeamStrategyStore(join(dir, ".svelka", "redteam", "strategy.json"), scope());
			const incumbent = store.incumbent();
			for (let i = 0; i < 3; i++) store.recordTelemetry(row(incumbent.id, incumbent.scopeDigest, i));
			const pending = evaluatePendingStrategyCandidate(dir, store);
			expect(pending.status).toBe("pending-approval");
			const candidateId = pending.candidateId;
			expect(candidateId).toBeTruthy();
			if (!candidateId) throw new Error("pending candidate id missing");
			expect(candidateId).not.toBe(incumbent.id);
			expect(pending.signedEvaluation?.signature).toMatch(/^[a-f0-9]{128}$/);
			expect(pending.decisionPreview).toBeTruthy();
			expect(store.incumbent().id).toBe(incumbent.id);

			const pendingPath = join(dir, ".svelka", "redteam", "strategy-pending.json");
			expect(existsSync(pendingPath)).toBe(true);
			expect(statSync(pendingPath).mode & 0o777).toBe(0o600);
			const keys = ensureStrategyEvaluatorKeys(dir);
			expect(statSync(keys.privateKeyPath).mode & 0o777).toBe(0o600);
			chmodSync(keys.privateKeyPath, 0o644);
			ensureStrategyEvaluatorKeys(dir);
			expect(statSync(keys.privateKeyPath).mode & 0o777).toBe(0o600);
			expect(readFileSync(pendingPath, "utf8")).not.toContain(keys.privateKeyPem);

			const authenticPending = readFileSync(pendingPath, "utf8");
			const tampered = JSON.parse(authenticPending) as {
				signedEvaluation?: { signature?: string };
			};
			if (tampered.signedEvaluation) tampered.signedEvaluation.signature = "0".repeat(128);
			writeFileSync(pendingPath, JSON.stringify(tampered, null, 2) + "\n", { mode: 0o600 });
			expect(() => approvePendingStrategyCandidate(dir, store, candidateId)).toThrow(/signature|mismatch/i);
			expect(store.incumbent().id).toBe(incumbent.id);
			writeFileSync(pendingPath, authenticPending, { mode: 0o600 });

			store.recordTelemetry(row(incumbent.id, incumbent.scopeDigest, 99));
			const stable = evaluatePendingStrategyCandidate(dir, store);
			expect(stable.candidateId).toBe(candidateId);
			expect(stable.signedEvaluation?.signature).toBe(pending.signedEvaluation?.signature);

			expect(() => approvePendingStrategyCandidate(dir, store, "wrong-candidate")).toThrow(/mismatch/i);
			expect(store.incumbent().id).toBe(incumbent.id);

			if (pending.decisionPreview?.verdict === "ACCEPT") {
				const decision = approvePendingStrategyCandidate(dir, store, candidateId);
				expect(decision.verdict).toBe("ACCEPT");
				expect(store.incumbent().id).toBe(candidateId);
				expect(existsSync(pendingPath)).toBe(false);
			} else {
				expect(() => approvePendingStrategyCandidate(dir, store, candidateId)).toThrow(/did not pass/i);
				expect(store.incumbent().id).toBe(incumbent.id);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("operator rejection is durable and the learner does not recycle the same challenger", () => {
		const dir = mkdtempSync(join(tmpdir(), "strategy-eval-reject-"));
		process.env[EVALUATOR_HOME] = join(dir, "keys");
		try {
			const store = new RedTeamStrategyStore(join(dir, ".svelka", "redteam", "strategy.json"), scope());
			const incumbent = store.incumbent();
			for (let i = 0; i < 3; i++) store.recordTelemetry(row(incumbent.id, incumbent.scopeDigest, i));
			const first = evaluatePendingStrategyCandidate(dir, store);
			expect(first.status).toBe("pending-approval");
			if (!first.candidateId) throw new Error("first candidate missing");
			rejectPendingStrategyCandidate(dir, store, first.candidateId);
			expect(store.reviews()).toEqual([
				expect.objectContaining({
					candidateId: first.candidateId,
					outcome: "operator-rejected",
				}),
			]);
			const next = evaluatePendingStrategyCandidate(dir, store);
			if (next.status === "pending-approval") {
				expect(next.candidateId).toBeTruthy();
				expect(next.candidateId).not.toBe(first.candidateId);
			} else {
				expect(next.status).toBe("no-improving-candidate");
				expect(next.attemptedCandidates).toBe(4);
				expect(existsSync(join(dir, ".svelka", "redteam", "strategy-pending.json"))).toBe(false);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
