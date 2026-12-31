import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import {
	computeProposalHash,
	listAppliedProposals,
	PROPOSAL_LOG_WINDOW,
	withMetaPromotionBatch,
	type ImprovementProposal,
} from "./meta-improvement.ts";
import {
	applyScopedPromotionEvaluation,
	listSleepQueue,
	runSleepPromotionCycle,
	type BaselineNoiseEntry,
	type PairedEvaluationCase,
} from "./promotion-runner.ts";

const homes: string[] = [];

afterEach(() => {
	for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

function makeHome(): string {
	const h = realpathSync(mkdtempSync(join(tmpdir(), "cls-rsi-batch-")));
	homes.push(h);
	return h;
}

function metaDir(home: string): string {
	return join(home, ".svelka", "meta-improvement");
}

function makeProposal(index: number, overrides: Partial<ImprovementProposal> = {}): ImprovementProposal {
	const base: ImprovementProposal = {
		id: `prop-${index}`,
		createdAt: `2026-01-01T00:00:${String(index % 60).padStart(2, "0")}.000Z`,
		domain: "workflow",
		status: "validated",
		description: `proposal ${index}`,
		triggerPattern: `pattern-${index}`,
		evidenceEpisodeIds: [`ep-${index}-1`, `ep-${index}-2`, `ep-${index}-3`],
		confidence: 0.85,
		improvement: {
			type: "modify_workflow",
			target: `target-${index}`,
			content: `Use deterministic rule ${index}`,
		},
		validated: true,
		...overrides,
	};
	return {
		...base,
		proposalHash: overrides.proposalHash ?? computeProposalHash(base),
	};
}

function writeProposals(home: string, proposals: ImprovementProposal[]): string {
	const dir = metaDir(home);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	writeFileSync(join(dir, "proposals.json"), `${JSON.stringify(proposals, null, 2)}\n`, { mode: 0o600 });
	return dir;
}

const BASELINE_CASES: readonly PairedEvaluationCase[] = [
	{ id: "c1", passed: false, tokens: 100 },
	{ id: "c2", passed: false, tokens: 100 },
	{ id: "c3", passed: true, tokens: 100 },
];

describe("CLS-RSI batched Sleep promotion runner and meta-improvement parity", () => {
	test("300-proposal runSleepPromotionCycle maintains full parity across proposals, applied, evaluations, queue, noise, and PROPOSAL_LOG_WINDOW", () => {
		const home = makeHome();
		const proposals: ImprovementProposal[] = [];
		for (let i = 0; i < 300; i++) {
			if (i < 10) {
				proposals.push(
					makeProposal(i, {
						status: "accepted",
						promotionTier: "scoped",
						baselineHash: "base-300",
						appliedAt: "2026-01-01T00:00:00.000Z",
					}),
				);
			} else if (i < 20) {
				proposals.push(makeProposal(i, { holdoutRejected: true }));
			} else {
				proposals.push(makeProposal(i));
			}
		}
		const dir = writeProposals(home, proposals);
		writeFileSync(join(dir, "applied.json"), `${JSON.stringify(proposals.slice(0, 10), null, 2)}\n`, {
			mode: 0o600,
		});
		// Pre-queue prop-10..14 (even though holdoutRejected) to verify holdout rejection path in batch;
		// prop-15..19 are not pre-queued and must never be enqueued.
		writeFileSync(
			join(dir, "sleep-queue.json"),
			`${JSON.stringify(
				proposals.slice(10, 15).map((p) => ({
					proposalId: p.id,
					proposalHash: p.proposalHash!,
					baselineHash: "base-300",
					status: "queued",
					enqueuedAt: "2026-01-01T00:00:00.000Z",
				})),
				null,
				2,
			)}\n`,
			{ mode: 0o600 },
		);

		// Seed 850 pre-existing log entries to verify PROPOSAL_LOG_WINDOW (1000) truncation parity
		const seededLogs = Array.from({ length: 850 }, (_, idx) =>
			JSON.stringify({ at: "2026-01-01T00:00:00.000Z", action: "seed", seq: idx }),
		);
		writeFileSync(join(dir, "proposal-log.jsonl"), `${seededLogs.join("\n")}\n`, { mode: 0o600 });

		const started = performance.now();
		const outcomes = runSleepPromotionCycle({
			home,
			baselineHash: "base-300",
			baselineCases: BASELINE_CASES,
			evaluateCandidate: (proposal) => {
				const num = Number.parseInt(proposal.id.slice("prop-".length), 10);
				if (num >= 280) return null; // leave 280..299 queued
				if (num >= 250) {
					// 250..279 regress (negativeFlips >= fixed)
					return {
						evaluationId: `eval-${proposal.id}`,
						candidateCases: [
							{ id: "c1", passed: false, tokens: 90 },
							{ id: "c2", passed: false, tokens: 90 },
							{ id: "c3", passed: false, tokens: 90 },
						],
						repeatBaselineRates: [0.33, 0.34],
					};
				}
				return {
					evaluationId: `eval-${proposal.id}`,
					candidateCases: [
						{ id: "c1", passed: true, tokens: 80 },
						{ id: "c2", passed: true, tokens: 80 },
						{ id: "c3", passed: true, tokens: 80 },
					],
					repeatBaselineRates: [0.33, 0.34],
				};
			},
		});
		const elapsedMs = performance.now() - started;

		// 300 total - 10 holdoutRejected - 20 null evaluations = 270 outcomes
		expect(outcomes).toHaveLength(270);
		expect(elapsedMs).toBeLessThan(1500);

		const promotedOutcomes = outcomes.filter((o) => o.decision === "promote" && o.accepted);
		const rejectedOutcomes = outcomes.filter((o) => o.decision === "reject" && !o.accepted);
		expect(promotedOutcomes).toHaveLength(240); // 0..9 + 20..249
		expect(rejectedOutcomes).toHaveLength(30); // 250..279

		const storedProposals = JSON.parse(readFileSync(join(dir, "proposals.json"), "utf8")) as ImprovementProposal[];
		const byId = new Map(storedProposals.map((p) => [p.id, p]));
		expect(byId.get("prop-0")?.promotionTier).toBe("permanent");
		expect(byId.get("prop-12")?.status).toBe("rejected"); // pre-queued holdoutRejected rejected in batch
		expect(byId.get("prop-17")?.status).toBe("validated"); // unqueued holdoutRejected never enqueued
		expect(byId.get("prop-249")?.promotionTier).toBe("permanent");
		expect(byId.get("prop-250")?.status).toBe("rejected");
		expect(byId.get("prop-250")?.holdoutRejected).toBe(true);
		expect(byId.get("prop-280")?.status).toBe("validated");

		const applied = listAppliedProposals(home);
		expect(applied).toHaveLength(240);
		expect(new Set(applied.map((a) => a.id)).size).toBe(240);
		expect(applied.every((a) => a.promotionTier === "permanent")).toBe(true);

		const evaluations = JSON.parse(readFileSync(join(dir, "evaluations.json"), "utf8")) as Array<{
			evaluationId: string;
			accepted: boolean;
		}>;
		expect(evaluations).toHaveLength(270);

		const queue = listSleepQueue(home);
		expect(queue).toHaveLength(295); // 5 pre-queued holdout + 290 eligible; prop-15..19 never enqueued
		expect(queue.filter((q) => q.status === "promoted")).toHaveLength(240);
		expect(queue.filter((q) => q.status === "rejected")).toHaveLength(30);
		expect(queue.filter((q) => q.status === "queued")).toHaveLength(25); // 5 pre-queued holdout + 20 null-eval

		const logLines = readFileSync(join(dir, "proposal-log.jsonl"), "utf8").trim().split("\n");
		expect(logLines).toHaveLength(PROPOSAL_LOG_WINDOW);
		const parsedLogs = logLines.map((line) => JSON.parse(line) as { action: string; seq?: number });
		// 850 seeded + 5 holdout reject + 240 accept + 30 cls_rsi reject = 1125 total -> oldest 125 dropped
		expect(parsedLogs[0]?.action).toBe("seed");
		expect(parsedLogs[0]?.seq).toBe(125);
		expect(parsedLogs.at(-1)?.action).toBe("reject");

		const noise = JSON.parse(readFileSync(join(dir, "baseline-noise.json"), "utf8")) as BaselineNoiseEntry[];
		expect(noise).toHaveLength(1);
		expect(noise[0]?.baselineHash).toBe("base-300");
		expect(noise[0]?.passRates.length).toBeLessThanOrEqual(64);
		expect(noise[0]?.tokensSpent).toBe(270 * 300);
	});

	test("handles proposalHash collisions/mismatches, same-batch evaluationId dedup, and does not pollute baseline-noise on invalid proofs", () => {
		const home = makeHome();
		const p1 = makeProposal(1);
		const p2 = makeProposal(2);
		// p3 has identical domain + improvement content as p1 (legitimate hash collision for same rule)
		const p3 = makeProposal(3, {
			improvement: { ...p1.improvement },
			proposalHash: p1.proposalHash,
		});
		const dir = writeProposals(home, [p1, p2, p3]);

		// Mismatched hash targeting p1 using p2's hash must fail closed and NOT write baseline-noise.json
		const mismatch = applyScopedPromotionEvaluation(home, {
			proposalId: p1.id,
			evaluationId: "eval-mismatch",
			proposalHash: p2.proposalHash!,
			baselineHash: "base-collision",
			fixed: 2,
			negativeFlips: 0,
			heldOutDelta: 0.2,
			noiseFloor: 0.01,
			baselineMeasurements: [0.4, 0.45],
			verificationTokens: 200,
		});
		expect(mismatch.accepted).toBe(false);
		expect(mismatch.reason).toBe("proposal_hash_mismatch");
		expect(() => readFileSync(join(dir, "baseline-noise.json"), "utf8")).toThrow();

		const batchResults = withMetaPromotionBatch(home, (ctx) => {
			// Legitimate accept for p1 even though p3 shares the same canonical hash
			const first = ctx.accept(p1.id, {
				proposalId: p1.id,
				evaluationId: "eval-shared-1",
				proposalHash: p1.proposalHash!,
				baselineHash: "base-collision",
				fixed: 2,
				negativeFlips: 0,
				heldOutDelta: 0.2,
				noiseFloor: 0.01,
				verificationTokens: 250,
			});
			// Duplicate evaluationId within the same batch for p1 returns true without double-counting tokens
			const replaySame = ctx.accept(p1.id, {
				proposalId: p1.id,
				evaluationId: "eval-shared-1",
				proposalHash: p1.proposalHash!,
				baselineHash: "base-collision",
				fixed: 2,
				negativeFlips: 0,
				heldOutDelta: 0.2,
				noiseFloor: 0.01,
				verificationTokens: 999,
			});
			// Same evaluationId replayed against p3 must be rejected
			const replayOther = ctx.accept(p3.id, {
				proposalId: p3.id,
				evaluationId: "eval-shared-1",
				proposalHash: p3.proposalHash!,
				baselineHash: "base-collision",
				fixed: 2,
				negativeFlips: 0,
				heldOutDelta: 0.2,
				noiseFloor: 0.01,
				verificationTokens: 999,
			});
			// Distinct evaluationId for p3 with its canonical hash still succeeds
			const third = ctx.accept(p3.id, {
				proposalId: p3.id,
				evaluationId: "eval-shared-3",
				proposalHash: p3.proposalHash!,
				baselineHash: "base-collision",
				fixed: 2,
				negativeFlips: 0,
				heldOutDelta: 0.2,
				noiseFloor: 0.01,
				verificationTokens: 300,
			});
			return { first, replaySame, replayOther, third };
		});

		expect(batchResults).toEqual({
			first: true,
			replaySame: true,
			replayOther: false,
			third: true,
		});

		const proposals = JSON.parse(readFileSync(join(dir, "proposals.json"), "utf8")) as ImprovementProposal[];
		expect(proposals.find((p) => p.id === p1.id)?.verificationTokens).toBe(250);
		expect(proposals.find((p) => p.id === p3.id)?.verificationTokens).toBe(300);

		// Replaying eval-shared-1 via applyScopedPromotionEvaluation with baselineMeasurements must not write noise
		const replayOutcome = applyScopedPromotionEvaluation(home, {
			proposalId: p1.id,
			evaluationId: "eval-shared-1",
			proposalHash: p1.proposalHash!,
			baselineHash: "base-collision",
			fixed: 2,
			negativeFlips: 0,
			heldOutDelta: 0.2,
			noiseFloor: 0.01,
			baselineMeasurements: [0.1, 0.9],
			verificationTokens: 500,
		});
		expect(replayOutcome.replayed).toBe(true);
		expect(replayOutcome.reason).toBe("duplicate_evaluation_id");
		expect(replayOutcome.verificationTokens).toBe(0);
	});

	test("removes duplicate legacy applied.json entries on reject and fails closed on corrupt log or symlinked queue before mutating proposals", () => {
		const home = makeHome();
		const p1 = makeProposal(1, { status: "accepted", promotionTier: "scoped" });
		const p2 = makeProposal(2);
		const dir = writeProposals(home, [p1, p2]);
		// Legacy duplicate entries for p1 in applied.json
		writeFileSync(join(dir, "applied.json"), `${JSON.stringify([p1, p1], null, 2)}\n`, { mode: 0o600 });

		const rejected = applyScopedPromotionEvaluation(home, {
			proposalId: p1.id,
			evaluationId: "eval-reject-dup",
			proposalHash: p1.proposalHash!,
			baselineHash: "base-dup",
			fixed: 0,
			negativeFlips: 2,
			heldOutDelta: -0.2,
			noiseFloor: 0.01,
			verificationTokens: 100,
		});
		expect(rejected.accepted).toBe(false);
		expect(rejected.decision).toBe("reject");
		expect(listAppliedProposals(home)).toEqual([]);

		// Corrupt proposal-log.jsonl must abort flush before modifying proposals.json or sleep-queue.json
		writeFileSync(join(dir, "proposal-log.jsonl"), '{"broken":\n', { mode: 0o600 });
		expect(() =>
			runSleepPromotionCycle({
				home,
				baselineHash: "base-corrupt",
				baselineCases: BASELINE_CASES,
				evaluateCandidate: (p) => ({
					evaluationId: `eval-${p.id}`,
					candidateCases: [
						{ id: "c1", passed: true, tokens: 50 },
						{ id: "c2", passed: true, tokens: 50 },
						{ id: "c3", passed: true, tokens: 50 },
					],
				}),
			}),
		).toThrow();
		const afterCorrupt = JSON.parse(readFileSync(join(dir, "proposals.json"), "utf8")) as ImprovementProposal[];
		expect(afterCorrupt.find((p) => p.id === p2.id)?.status).toBe("validated");

		// Symlinked sleep-queue.json must fail closed before mutating proposals.json
		writeFileSync(join(dir, "proposal-log.jsonl"), "", { mode: 0o600 });
		const outside = join(makeHome(), "outside.json");
		writeFileSync(outside, "[]\n", { mode: 0o600 });
		rmSync(join(dir, "sleep-queue.json"), { force: true });
		symlinkSync(outside, join(dir, "sleep-queue.json"));
		expect(() =>
			runSleepPromotionCycle({
				home,
				baselineHash: "base-sym",
				baselineCases: BASELINE_CASES,
				evaluateCandidate: (p) => ({
					evaluationId: `eval-sym-${p.id}`,
					candidateCases: [
						{ id: "c1", passed: true, tokens: 50 },
						{ id: "c2", passed: true, tokens: 50 },
						{ id: "c3", passed: true, tokens: 50 },
					],
				}),
			}),
		).toThrow(/refuses symlink/);
		const afterSymlink = JSON.parse(readFileSync(join(dir, "proposals.json"), "utf8")) as ImprovementProposal[];
		expect(afterSymlink.find((p) => p.id === p2.id)?.status).toBe("validated");
	});
});
