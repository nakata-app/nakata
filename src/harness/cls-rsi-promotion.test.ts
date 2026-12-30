import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import type { EpisodeOutcome } from "../evolution/types.ts";
import { learnedGuidanceSection, runSelfImprovingPipeline } from "./integration.ts";
import {
	acceptProposal,
	computeProposalHash,
	computeRsiVerificationTax,
	listAppliedProposals,
} from "./meta-improvement.ts";
import {
	applyScopedPromotionEvaluation,
	computePairedPromotionEvidence,
	getCalibratedBaselineNoise,
	listSleepQueue,
	recordBaselineMeasurement,
} from "./promotion-runner.ts";

const homes: string[] = [];

afterEach(() => {
	for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

function makeHome(): string {
	const h = mkdtempSync(joinTemp());
	homes.push(h);
	return h;
}

function joinTemp(): string {
	return `${tmpdir()}/cls-rsi-e2e-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function makeEpisode(
	id: string,
	cwdDigest: string,
	overrides: Partial<EpisodeOutcome> = {},
): EpisodeOutcome {
	return {
		version: 1,
		episodeId: id,
		sessionId: "s-cls",
		repository: { cwdDigest, initialHead: "h1", attestation: "git:head" },
		hashes: { model: "m1", prompt: "p1", toolSchema: "t1" },
		toolTrace: [
			{
				sequence: 1,
				name: "Bash",
				inputHash: "in",
				resultHash: "out",
				isError: true,
				durationMs: 12,
			},
		],
		workspace: { beforeHash: "a", afterHash: "a" },
		mutations: [],
		checks: [{ name: "bun test", status: "failed", required: true, durationMs: 25 }],
		stopReason: "tool failed",
		durationMs: 100,
		tokens: { input: 100, output: 50 },
		costUsd: 0.01,
		outcome: "FAILED",
		startedAt: "2026-01-01T00:00:00.000Z",
		finishedAt: "2026-01-01T00:00:01.000Z",
		...overrides,
	};
}

describe("CLS-RSI real Wake->Sleep promotion runner, replay safety, and scope enforcement", () => {
	test("real pipeline transitions proposed -> scoped -> permanent, isolates scoped guidance, and prevents replay/cross-candidate cheats", () => {
		const home = makeHome();
		const repoA = "digest-repo-alpha";
		const repoB = "digest-repo-beta";

		// 3 failures in repoA produce 2 proposals (tool_selection:Bash and check:bun test / workflow:no-mutations)
		runSelfImprovingPipeline({ episode: makeEpisode("e1", repoA), home });
		runSelfImprovingPipeline({ episode: makeEpisode("e2", repoA), home });
		const wakeRes = runSelfImprovingPipeline({ episode: makeEpisode("e3", repoA), home });
		expect(wakeRes.newProposals.length).toBeGreaterThanOrEqual(2);
		expect(wakeRes.proposalReview?.accepted.length).toBeGreaterThanOrEqual(2);

		// All Wake-accepted proposals start strictly "scoped" and appear in the Sleep evaluation queue
		const appliedWake = listAppliedProposals(home);
		expect(appliedWake.every((p) => p.promotionTier === "scoped")).toBe(true);
		const queued = listSleepQueue(home);
		expect(queued.length).toBe(appliedWake.length);

		// Scoped injection must NOT leak into repoB or an unrelated task in repoA
		expect(learnedGuidanceSection(home, { cwdDigest: repoB, task: "fix bash command" })).toBe("");
		expect(learnedGuidanceSection(home, { cwdDigest: repoA, task: "explain CSS flexbox" })).toBe("");
		// Matching repoA + relevant domain term injects scoped guidance
		expect(learnedGuidanceSection(home, { cwdDigest: repoA, task: "debug bash script" })).toContain("Bash");

		const [first, second] = appliedWake;
		expect(first).toBeDefined();
		expect(second).toBeDefined();

		// Cross-candidate proof: second's canonical hash CANNOT promote first
		const secondHash = computeProposalHash(second!);
		const crossAttempt = applyScopedPromotionEvaluation(home, {
			proposalId: first!.id,
			evaluationId: "eval-cross-1",
			proposalHash: secondHash,
			baselineHash: "base-alpha",
			fixed: 4,
			negativeFlips: 0,
			heldOutDelta: 0.1,
			noiseFloor: 0.02,
			verificationTokens: 300,
		});
		expect(crossAttempt.accepted).toBe(false);
		expect(crossAttempt.reason).toBe("proposal_hash_mismatch");
		expect(acceptProposal(first!.id, home, {
			proposalHash: secondHash,
			baselineHash: "base-alpha",
			fixed: 4,
			negativeFlips: 0,
			heldOutDelta: 0.1,
			noiseFloor: 0.02,
			verificationTokens: 300,
		})).toBe(false);
		expect(listAppliedProposals(home).find((p) => p.id === first!.id)?.promotionTier).toBe("scoped");

		// Measure noiseFloor strictly per baselineHash without mixing distinct baselines
		const floorA = recordBaselineMeasurement(home, "base-alpha", [0.5, 0.52, 0.48], 90);
		const floorB = recordBaselineMeasurement(home, "base-beta", [0.1, 0.9], 90);
		expect(floorA).toBeDefined();
		expect(floorB).toBeDefined();
		expect(getCalibratedBaselineNoise(home, "base-alpha")).toBe(floorA);
		expect(getCalibratedBaselineNoise(home, "base-beta")).toBe(floorB);
		expect(floorA!).toBeLessThan(floorB!);

		// Real Sleep cycle via runSelfImprovingPipeline promotes `first` from scoped -> permanent
		const verifiedEp = makeEpisode("e4-sleep", repoA, {
			outcome: "VERIFIED",
			toolTrace: [{ sequence: 1, name: "Bash", inputHash: "in", resultHash: "ok", isError: false, durationMs: 10 }],
			checks: [{ name: "bun test", status: "passed", required: true, durationMs: 20 }],
			stopReason: "stop",
		});
		const sleepRun = runSelfImprovingPipeline({
			episode: verifiedEp,
			home,
			sleepEvaluation: {
				baselineHash: "base-alpha",
				baselineCases: [
					{ id: "h1", passed: false, tokens: 120 },
					{ id: "h2", passed: false, tokens: 130 },
					{ id: "h3", passed: true, tokens: 100 },
				],
				evaluateCandidate: (proposal, baselineCases) =>
					proposal.id === first!.id
						? {
								evaluationId: "eval-sleep-first-1",
								candidateCases: [
									{ id: "h1", passed: true, tokens: 110 },
									{ id: "h2", passed: true, tokens: 115 },
									{ id: "h3", passed: true, tokens: 95 },
								],
								repeatBaselineRates: [0.33, 0.34],
							}
						: null,
			},
		});
		expect(sleepRun.sleepPromotions).toHaveLength(1);
		expect(sleepRun.sleepPromotions![0]!.accepted).toBe(true);
		expect(sleepRun.sleepPromotions![0]!.verificationTokens).toBe(670);

		// First is now "permanent" and injects even in unrelated repoB; second remains "scoped"
		const afterSleep = listAppliedProposals(home);
		const upgraded = afterSleep.find((p) => p.id === first!.id)!;
		const untouched = afterSleep.find((p) => p.id === second!.id)!;
		expect(upgraded.promotionTier).toBe("permanent");
		expect(upgraded.verificationTokens).toBe(670);
		expect(untouched.promotionTier).toBe("scoped");
		expect(learnedGuidanceSection(home, { cwdDigest: repoB, task: "unrelated" })).toContain(
			upgraded.improvement.content,
		);
		expect(learnedGuidanceSection(home, { cwdDigest: repoB, task: "unrelated" })).not.toContain(
			untouched.improvement.content,
		);

		// Replayed evaluationId must NOT re-promote `second` or double-count verificationTokens
		const replayEvidence = computePairedPromotionEvidence({
			proposal: first!,
			baselineHash: "base-alpha",
			evaluationId: "eval-sleep-first-1",
			baselineCases: [{ id: "h1", passed: false, tokens: 100 }],
			candidateCases: [{ id: "h1", passed: true, tokens: 100 }],
		});
		const replayed = applyScopedPromotionEvaluation(home, replayEvidence);
		expect(replayed.replayed).toBe(true);
		expect(replayed.verificationTokens).toBe(0);
		expect(listAppliedProposals(home).find((p) => p.id === first!.id)?.verificationTokens).toBe(670);

		// Verification token tax reflects the exact single-counted 670 tokens
		const tax = computeRsiVerificationTax(home);
		expect(tax.totalVerificationTokens).toBe(670);
		expect(tax.permanentCount).toBe(1);
		expect(tax.scopedCount).toBe(afterSleep.length - 1);
	});
});
