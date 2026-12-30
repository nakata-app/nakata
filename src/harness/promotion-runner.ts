// CLS-RSI Sleep Evaluation Queue & Deterministic Promotion Runner.
// Bridges Wake ("scoped" acceptance + queue enqueue) and Sleep (held-out paired
// verification, single-baseline noise floor measurement, replay deduplication,
// and verified permanent promotion).

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { EpisodeOutcome } from "../evolution/types.ts";
import { runtimeHome } from "../profile/runtime.ts";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import { withDirLock } from "../utils/dir-lock.ts";
import { resolveNakataStateDir } from "../utils/nakata-state-dir.ts";
import { assertNoSymlinkAncestors } from "../utils/private-path.ts";
import {
	acceptProposal,
	computeBaselineNoiseFloor,
	computeProposalHash,
	evaluatePromotion,
	type ImprovementProposal,
	type ImprovementScope,
	type PromotionDecision,
	type PromotionEvidence,
	rejectProposal,
} from "./meta-improvement.ts";

const RUNNER_LABEL = "cls-rsi promotion runner";

export interface ScopedPromotionEvidence extends PromotionEvidence {
	proposalId: string;
	evaluationId: string;
	proposalHash: string;
	baselineHash: string;
}

export interface SleepQueueEntry {
	proposalId: string;
	proposalHash: string;
	baselineHash: string;
	scope?: ImprovementScope;
	status: "queued" | "promoted" | "rejected";
	enqueuedAt: string;
	evaluatedAt?: string;
	evaluationId?: string;
}

export interface BaselineNoiseEntry {
	baselineHash: string;
	passRates: number[];
	tokensSpent: number;
	updatedAt: string;
}

export interface PairedEvaluationCase {
	id: string;
	passed: boolean;
	tokens: number;
}

export interface SleepPromotionOutcome {
	proposalId: string;
	evaluationId: string;
	decision: PromotionDecision;
	accepted: boolean;
	replayed: boolean;
	verificationTokens: number;
	reason?: string;
}

function runnerPaths(home: string) {
	const root = join(resolveNakataStateDir(home), "meta-improvement");
	return {
		root,
		proposals: join(root, "proposals.json"),
		sleepQueue: join(root, "sleep-queue.json"),
		baselineNoise: join(root, "baseline-noise.json"),
		evaluations: join(root, "evaluations.json"),
	};
}

function withRunnerLock<T>(home: string, fn: (paths: ReturnType<typeof runnerPaths>) => T): T {
	const paths = runnerPaths(home);
	assertNoSymlinkAncestors(paths.root, RUNNER_LABEL);
	mkdirSync(paths.root, { recursive: true, mode: 0o700 });
	assertNoSymlinkAncestors(paths.root, RUNNER_LABEL);
	const lock = join(paths.root, ".store.lock");
	assertNoSymlinkAncestors(lock, RUNNER_LABEL);
	return withDirLock(lock, () => fn(paths));
}

function readJsonArraySafe<T>(path: string): T[] {
	if (!existsSync(path)) return [];
	assertNoSymlinkAncestors(path, RUNNER_LABEL);
	const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
	if (!Array.isArray(parsed)) throw new Error(`${RUNNER_LABEL} expected array in ${path}`);
	return parsed as T[];
}

function writeJsonArraySafe<T>(path: string, data: T[]): void {
	assertNoSymlinkAncestors(path, RUNNER_LABEL);
	atomicWriteFile(path, JSON.stringify(data, null, 2) + "\n");
}

export function computeBaselineHash(input: {
	episodes?: readonly Pick<EpisodeOutcome, "episodeId" | "hashes" | "outcome">[];
	label?: string;
}): string {
	const payload = input.episodes?.length
		? input.episodes.map((e) => ({ id: e.episodeId, h: e.hashes, o: e.outcome }))
		: (input.label ?? "default-baseline");
	return `base:${createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 20)}`;
}

/**
 * Record repeated baseline pass-rate measurements keyed strictly by `baselineHash`.
 * Never mixes measurements from different baselines.
 */
export function recordBaselineMeasurement(
	home: string = runtimeHome(),
	baselineHash: string,
	passRates: readonly number[],
	tokensSpent = 0,
): number | undefined {
	if (!baselineHash.trim()) return undefined;
	return withRunnerLock(home, (paths) => {
		const store = readJsonArraySafe<BaselineNoiseEntry>(paths.baselineNoise);
		const valid = passRates.filter((r) => Number.isFinite(r) && r >= 0 && r <= 1);
		let entry = store.find((s) => s.baselineHash === baselineHash);
		if (!entry) {
			entry = {
				baselineHash,
				passRates: [],
				tokensSpent: 0,
				updatedAt: new Date().toISOString(),
			};
			store.push(entry);
		}
		entry.passRates = [...entry.passRates, ...valid].slice(-64);
		entry.tokensSpent += Math.max(0, Number.isFinite(tokensSpent) ? tokensSpent : 0);
		entry.updatedAt = new Date().toISOString();
		writeJsonArraySafe(paths.baselineNoise, store);
		return computeBaselineNoiseFloor(entry.passRates);
	});
}

export function getCalibratedBaselineNoise(
	home: string = runtimeHome(),
	baselineHash: string,
): number | undefined {
	const path = runnerPaths(home).baselineNoise;
	if (!existsSync(path)) return undefined;
	const store = readJsonArraySafe<BaselineNoiseEntry>(path);
	const entry = store.find((s) => s.baselineHash === baselineHash);
	return entry ? computeBaselineNoiseFloor(entry.passRates) : undefined;
}

/** Queue validated / scoped proposals for asynchronous Sleep held-out evaluation. */
export function enqueueSleepEvaluation(
	home: string = runtimeHome(),
	proposalId: string,
	baselineHash: string,
): SleepQueueEntry | null {
	return withRunnerLock(home, (paths) => {
		const proposals = readJsonArraySafe<ImprovementProposal>(paths.proposals);
		const proposal = proposals.find((p) => p.id === proposalId);
		if (!proposal || proposal.holdoutRejected || proposal.status === "rejected" || proposal.status === "expired") {
			return null;
		}
		if (proposal.status === "accepted" && proposal.promotionTier === "permanent") {
			return null;
		}
		const queue = readJsonArraySafe<SleepQueueEntry>(paths.sleepQueue);
		const existing = queue.find((item) => item.proposalId === proposalId && item.status === "queued");
		if (existing) return existing;
		const entry: SleepQueueEntry = {
			proposalId,
			proposalHash: proposal.proposalHash ?? computeProposalHash(proposal),
			baselineHash,
			...(proposal.scope ? { scope: proposal.scope } : {}),
			status: "queued",
			enqueuedAt: new Date().toISOString(),
		};
		queue.push(entry);
		writeJsonArraySafe(paths.sleepQueue, queue);
		return entry;
	});
}

export function listSleepQueue(home: string = runtimeHome()): SleepQueueEntry[] {
	return readJsonArraySafe<SleepQueueEntry>(runnerPaths(home).sleepQueue);
}

/**
 * Derive exact paired promotion metrics from real baseline vs candidate held-out
 * case runs, counting actual verification token cost and single-baseline SE noise floor.
 */
export function computePairedPromotionEvidence(options: {
	proposal: Pick<ImprovementProposal, "id" | "domain" | "improvement" | "proposalHash">;
	baselineHash: string;
	evaluationId: string;
	baselineCases: readonly PairedEvaluationCase[];
	candidateCases: readonly PairedEvaluationCase[];
	repeatBaselineRates?: readonly number[];
	noiseFloor?: number;
}): ScopedPromotionEvidence {
	const baselineById = new Map(options.baselineCases.map((c) => [c.id, c]));
	let fixed = 0;
	let negativeFlips = 0;
	let basePass = 0;
	let candPass = 0;
	let verificationTokens = 0;

	for (const b of options.baselineCases) {
		if (b.passed) basePass++;
		verificationTokens += Math.max(0, b.tokens);
	}
	for (const c of options.candidateCases) {
		if (c.passed) candPass++;
		verificationTokens += Math.max(0, c.tokens);
		const b = baselineById.get(c.id);
		if (b) {
			if (!b.passed && c.passed) fixed++;
			else if (b.passed && !c.passed) negativeFlips++;
		}
	}

	const baseRate = options.baselineCases.length > 0 ? basePass / options.baselineCases.length : 0;
	const candRate = options.candidateCases.length > 0 ? candPass / options.candidateCases.length : 0;
	const heldOutDelta =
		options.baselineCases.length > 0 && options.candidateCases.length > 0
			? Number((candRate - baseRate).toFixed(4))
			: undefined;

	const noiseFloor =
		options.noiseFloor ??
		(options.repeatBaselineRates?.length
			? computeBaselineNoiseFloor(options.repeatBaselineRates)
			: undefined);

	return {
		proposalId: options.proposal.id,
		evaluationId: options.evaluationId,
		proposalHash: options.proposal.proposalHash ?? computeProposalHash(options.proposal),
		baselineHash: options.baselineHash,
		fixed,
		negativeFlips,
		...(heldOutDelta !== undefined ? { heldOutDelta } : {}),
		...(noiseFloor !== undefined ? { noiseFloor } : {}),
		...(options.repeatBaselineRates?.length ? { baselineMeasurements: options.repeatBaselineRates } : {}),
		verificationTokens,
	};
}

/**
 * Execute one Sleep promotion evaluation under canonical hash + baseline +
 * evaluationId replay guards. Never promotes another candidate or double-counts tokens.
 */
export function applyScopedPromotionEvaluation(
	home: string = runtimeHome(),
	evidence: ScopedPromotionEvidence,
): SleepPromotionOutcome {
	const paths = runnerPaths(home);
	const proposals = readJsonArraySafe<ImprovementProposal>(paths.proposals);
	const proposal = proposals.find((p) => p.id === evidence.proposalId);
	if (!proposal) {
		return {
			proposalId: evidence.proposalId,
			evaluationId: evidence.evaluationId,
			decision: "reject",
			accepted: false,
			replayed: false,
			verificationTokens: 0,
			reason: "unknown_proposal",
		};
	}

	const evaluations = readJsonArraySafe<{
		evaluationId: string;
		proposalId: string;
		decision: PromotionDecision;
		accepted: boolean;
		verificationTokens: number;
	}>(paths.evaluations);
	const existingEval = evaluations.find((e) => e.evaluationId === evidence.evaluationId);
	if (existingEval) {
		return {
			proposalId: evidence.proposalId,
			evaluationId: evidence.evaluationId,
			decision: existingEval.decision,
			accepted: existingEval.proposalId === evidence.proposalId && existingEval.accepted,
			replayed: true,
			verificationTokens: 0,
			reason: "duplicate_evaluation_id",
		};
	}

	const canonicalHash = proposal.proposalHash ?? computeProposalHash(proposal);
	if (evidence.proposalHash !== canonicalHash) {
		return {
			proposalId: evidence.proposalId,
			evaluationId: evidence.evaluationId,
			decision: "reject",
			accepted: false,
			replayed: false,
			verificationTokens: 0,
			reason: "proposal_hash_mismatch",
		};
	}

	if (evidence.baselineMeasurements?.length) {
		recordBaselineMeasurement(home, evidence.baselineHash, evidence.baselineMeasurements);
	}
	const storedNoise = evidence.noiseFloor ?? getCalibratedBaselineNoise(home, evidence.baselineHash);
	const enriched: ScopedPromotionEvidence =
		storedNoise !== undefined ? { ...evidence, noiseFloor: storedNoise } : evidence;
	const decision = evaluatePromotion(enriched);
	const accepted = acceptProposal(evidence.proposalId, home, enriched);

	withRunnerLock(home, (lockedPaths) => {
		const queue = readJsonArraySafe<SleepQueueEntry>(lockedPaths.sleepQueue);
		let changed = false;
		for (const item of queue) {
			if (item.proposalId === evidence.proposalId && item.status === "queued") {
				item.status = decision === "reject" ? "rejected" : accepted ? "promoted" : "queued";
				item.evaluatedAt = new Date().toISOString();
				item.evaluationId = evidence.evaluationId;
				changed = true;
			}
		}
		if (changed) writeJsonArraySafe(lockedPaths.sleepQueue, queue);
	});

	return {
		proposalId: evidence.proposalId,
		evaluationId: evidence.evaluationId,
		decision,
		accepted,
		replayed: false,
		verificationTokens: Math.max(0, Number.isFinite(enriched.verificationTokens) ? enriched.verificationTokens : 0),
	};
}

/**
 * Deterministic Sleep cycle: evaluates queued Wake/scoped proposals against
 * held-out cases (supplied directly or via an evaluator callback) and promotes
 * passing proposals to "permanent" while permanently rejecting regressions.
 */
export function runSleepPromotionCycle(options: {
	home?: string;
	baselineHash: string;
	baselineCases: readonly PairedEvaluationCase[];
	evaluateCandidate: (
		proposal: ImprovementProposal,
		baselineCases: readonly PairedEvaluationCase[],
	) => {
		evaluationId: string;
		candidateCases: readonly PairedEvaluationCase[];
		repeatBaselineRates?: readonly number[];
	} | null;
}): SleepPromotionOutcome[] {
	const home = options.home ?? runtimeHome();
	const paths = runnerPaths(home);
	const proposals = readJsonArraySafe<ImprovementProposal>(paths.proposals);

	for (const p of proposals) {
		if (
			!p.holdoutRejected &&
			(p.status === "validated" || (p.status === "accepted" && p.promotionTier === "scoped"))
		) {
			enqueueSleepEvaluation(home, p.id, options.baselineHash);
		}
	}

	const queue = listSleepQueue(home).filter((item) => item.status === "queued");
	const outcomes: SleepPromotionOutcome[] = [];
	for (const entry of queue) {
		const proposal = proposals.find((p) => p.id === entry.proposalId);
		if (!proposal) continue;
		if (proposal.holdoutRejected) {
			rejectProposal(proposal.id, "holdout_regression", home);
			continue;
		}
		const run = options.evaluateCandidate(proposal, options.baselineCases);
		if (!run) continue;
		if (run.repeatBaselineRates?.length) {
			recordBaselineMeasurement(
				home,
				options.baselineHash,
				run.repeatBaselineRates,
				options.baselineCases.reduce((s, c) => s + Math.max(0, c.tokens), 0),
			);
		}
		const evidence = computePairedPromotionEvidence({
			proposal,
			baselineHash: options.baselineHash,
			evaluationId: run.evaluationId,
			baselineCases: options.baselineCases,
			candidateCases: run.candidateCases,
			repeatBaselineRates: run.repeatBaselineRates,
		});
		outcomes.push(applyScopedPromotionEvaluation(home, evidence));
	}
	return outcomes;
}
