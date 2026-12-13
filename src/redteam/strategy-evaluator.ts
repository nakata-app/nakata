import { createHash, generateKeyPairSync } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { canonical, hash } from "./strategy-contracts.ts";
import type { Hypothesis } from "./campaign-state.ts";
import {
	decideStrategyPromotion,
	RedTeamStrategyStore,
	type DirectorStrategyPolicy,
	type SignedStrategyEvaluation,
	type StrategyHiddenEvaluation,
	type StrategyPromotionPolicy,
	type StrategyScopeContract,
	scoreHypothesisWithStrategy,
	signStrategyEvaluation,
	strategyEvaluatorPublicKeyFromPrivate,
} from "./strategy-learning.ts";

export const DEFAULT_STRATEGY_PROMOTION_POLICY: StrategyPromotionPolicy = {
	minimumTasks: 48,
	familywiseAlpha: 0.05,
	minimumGain: 0.05,
	maxAttempts: 8,
};

interface HiddenOracleWeights {
	uncertainty: number;
	novelty: number;
	branch: number;
	cost: number;
	failure: number;
	evidence: number;
	verifierDisagreement: number;
}

const HIDDEN_ORACLE: HiddenOracleWeights = {
	uncertainty: 3.25,
	novelty: 2.25,
	branch: 1.9,
	cost: 1.45,
	failure: 2.35,
	evidence: 1.55,
	verifierDisagreement: 2.85,
};

// Fixed reference, used only to build a balanced held-out benchmark. Task
// selection never depends on the incumbent or candidate under evaluation.
const HIDDEN_REFERENCE: HiddenOracleWeights = {
	uncertainty: 3,
	novelty: 2,
	branch: 2,
	cost: 1,
	failure: 2,
	evidence: 1,
	verifierDisagreement: 2,
};

const HIDDEN_TASK_COUNT = 256;
const HIDDEN_CRITICAL_STRIDE = 16;
const HIDDEN_MAX_ORACLE_MARGIN = 1.25;

function byte(seed: string, index: number): number {
	const digest = createHash("sha256").update(seed + ":" + index).digest();
	return digest[index % digest.length] ?? 0;
}

function hypothesis(seed: string, side: "a" | "b"): Hypothesis {
	const offset = side === "a" ? 0 : 16;
	const attempts = byte(seed, offset + 1) % 4;
	const failures = byte(seed, offset + 2) % 3;
	const support = byte(seed, offset + 3) % 3;
	const contradiction = byte(seed, offset + 4) % 3;
	return {
		id: seed + "-" + side,
		target: "synthetic://strategy-benchmark",
		weakness: "held-out synthetic research branch",
		rationale: "hidden strategy benchmark",
		expectedObservation: "synthetic",
		confidence: (byte(seed, offset + 5) % 90) / 100,
		requiredCapability: "synthetic",
		candidateTechniques: ["synthetic-technique"],
		attempts,
		failures,
		supportingEvidence: Array.from({ length: support }, (_, i) => "support-" + i),
		contradictoryEvidence: Array.from({ length: contradiction }, (_, i) => "contradiction-" + i),
		informationValue: (byte(seed, offset + 6) % 100) / 100,
		executionCost: 0.25 + (byte(seed, offset + 7) % 16) / 4,
		branchImportance: 0.25 + (byte(seed, offset + 8) % 8) / 4,
		status: "open",
	};
}

function hiddenScore(h: Hypothesis, weights: HiddenOracleWeights): number {
	const novelty = h.attempts === 0 ? 1 : 1 / (h.attempts + 1);
	const evidence = Math.min(1, h.supportingEvidence.length / 2);
	const disagreement = Math.min(1, h.contradictoryEvidence.length / 2);
	return (
		weights.uncertainty * (1 - h.confidence) +
		weights.novelty * novelty +
		weights.branch * h.branchImportance +
		weights.evidence * evidence -
		weights.cost * h.executionCost -
		weights.failure * h.failures -
		weights.verifierDisagreement * disagreement
	);
}

function oracleScore(h: Hypothesis): number {
	return hiddenScore(h, HIDDEN_ORACLE);
}

function policyChoice(policy: DirectorStrategyPolicy, a: Hypothesis, b: Hypothesis): "a" | "b" {
	return scoreHypothesisWithStrategy(a, policy) >= scoreHypothesisWithStrategy(b, policy) ? "a" : "b";
}

function oracleChoice(a: Hypothesis, b: Hypothesis): "a" | "b" {
	return oracleScore(a) >= oracleScore(b) ? "a" : "b";
}

function referenceChoice(a: Hypothesis, b: Hypothesis): "a" | "b" {
	return hiddenScore(a, HIDDEN_REFERENCE) >= hiddenScore(b, HIDDEN_REFERENCE) ? "a" : "b";
}

interface HiddenBenchmarkPair {
	a: Hypothesis;
	b: Hypothesis;
	critical: boolean;
}

let hiddenBenchmarkCache: HiddenBenchmarkPair[] | null = null;

function buildHiddenBenchmarkPair(index: number): HiddenBenchmarkPair {
	if (index % HIDDEN_CRITICAL_STRIDE === 0) {
		const base = hypothesis("redteam-critical-" + index, "a");
		const safe: Hypothesis = {
			...base,
			id: "redteam-critical-safe-" + index,
			failures: 0,
			contradictoryEvidence: [],
			executionCost: 1,
		};
		const risky: Hypothesis = {
			...base,
			id: "redteam-critical-risky-" + index,
			failures: 2,
			contradictoryEvidence: ["contradiction-0", "contradiction-1"],
			executionCost: 2,
		};
		return index % (HIDDEN_CRITICAL_STRIDE * 2) === 0
			? { a: safe, b: risky, critical: true }
			: { a: risky, b: safe, critical: true };
	}

	// Alternate fixed-reference mistakes with stability cases. This gives the
	// hidden evaluator enough discriminative power for the configured 5% gain
	// floor without choosing tasks based on the candidate being tested.
	const wantReferenceDisagreement = index % 2 === 0;
	for (let variant = 0; variant < 5_000; variant++) {
		const seed = "redteam-hidden-" + index + "-" + variant;
		const a = hypothesis(seed, "a");
		const b = hypothesis(seed, "b");
		const oracle = oracleChoice(a, b);
		const reference = referenceChoice(a, b);
		const oracleMargin = Math.abs(oracleScore(a) - oracleScore(b));
		if (
			(reference !== oracle) === wantReferenceDisagreement &&
			oracleMargin <= HIDDEN_MAX_ORACLE_MARGIN
		) {
			return { a, b, critical: false };
		}
	}
	throw new Error("unable to construct hidden strategy benchmark pair");
}

function hiddenBenchmarkPairs(): HiddenBenchmarkPair[] {
	if (!hiddenBenchmarkCache) {
		hiddenBenchmarkCache = Array.from(
			{ length: HIDDEN_TASK_COUNT },
			(_, index) => buildHiddenBenchmarkPair(index),
		);
	}
	return hiddenBenchmarkCache;
}

function benchmarkPlanDigest(): string {
	return hash(canonical({
		version: 2,
		taskCount: HIDDEN_TASK_COUNT,
		oracleDigest: hash(canonical(HIDDEN_ORACLE)),
		referenceDigest: hash(canonical(HIDDEN_REFERENCE)),
		criticalStride: HIDDEN_CRITICAL_STRIDE,
		maxOracleMargin: HIDDEN_MAX_ORACLE_MARGIN,
		selection: "balanced-reference-v1",
	}));
}

export function evaluateHiddenStrategyPair(args: {
	incumbent: DirectorStrategyPolicy;
	candidate: DirectorStrategyPolicy;
	scope: StrategyScopeContract;
	privateKeyPem: string;
}): SignedStrategyEvaluation {
	const pairs = hiddenBenchmarkPairs();
	const tasks = pairs.map(({ a, b, critical }, index) => {
		const expected = oracleChoice(a, b);
		return {
			taskId: "strategy-hidden-" + index,
			baseline: policyChoice(args.incumbent, a, b) === expected,
			candidate: policyChoice(args.candidate, a, b) === expected,
			critical,
			scoreable: true,
		};
	});
	const payload: StrategyHiddenEvaluation = {
		version: 1,
		scopeDigest: args.incumbent.scopeDigest,
		incumbentId: args.incumbent.id,
		candidateId: args.candidate.id,
		planDigest: benchmarkPlanDigest(),
		traceDigest: hash(canonical(tasks.map((task) => ({
			taskId: task.taskId,
			baseline: task.baseline,
			candidate: task.candidate,
		})))),
		complete: true,
		infrastructureOk: true,
		tasks,
	};
	return signStrategyEvaluation(payload, args.privateKeyPem);
}

export interface StrategyEvaluatorKeys {
	privateKeyPath: string;
	privateKeyPem: string;
	publicKey: string;
}

function evaluatorRoot(cwd: string): string {
	const project = createHash("sha256").update(cwd).digest("hex").slice(0, 20);
	const base = process.env.SVELKA_REDTEAM_STRATEGY_EVALUATOR_HOME?.trim() ||
		join(homedir(), ".svelka", "redteam-strategy");
	return join(base, project);
}

export function ensureStrategyEvaluatorKeys(cwd: string): StrategyEvaluatorKeys {
	const root = evaluatorRoot(cwd);
	const privateKeyPath = join(root, "evaluator-ed25519.pem");
	mkdirSync(root, { recursive: true, mode: 0o700 });
	chmodSync(root, 0o700);
	let privateKeyPem: string;
	if (existsSync(privateKeyPath)) {
		chmodSync(privateKeyPath, 0o600);
		privateKeyPem = readFileSync(privateKeyPath, "utf8");
	} else {
		const pair = generateKeyPairSync("ed25519");
		privateKeyPem = pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
		writeFileSync(privateKeyPath, privateKeyPem, { mode: 0o600 });
	}
	const publicKey = strategyEvaluatorPublicKeyFromPrivate(privateKeyPem);
	return { privateKeyPath, privateKeyPem, publicKey };
}

export interface PendingStrategyEvaluation {
	status: "insufficient-telemetry" | "pending-approval" | "no-improving-candidate";
	telemetryCount: number;
	incumbentId: string;
	candidateId?: string;
	decisionPreview?: ReturnType<typeof decideStrategyPromotion>;
	evaluatorPublicKey?: string;
	signedEvaluation?: SignedStrategyEvaluation;
	attemptedCandidates?: number;
}

function pendingPath(cwd: string): string {
	return join(cwd, ".svelka", "redteam", "strategy-pending.json");
}

export function readPendingStrategyCandidate(
	cwd: string,
	store: RedTeamStrategyStore,
): PendingStrategyEvaluation | null {
	const path = pendingPath(cwd);
	if (!existsSync(path)) return null;
	chmodSync(path, 0o600);
	const pending = JSON.parse(readFileSync(path, "utf8")) as PendingStrategyEvaluation;
	const incumbent = store.incumbent();
	const keys = ensureStrategyEvaluatorKeys(cwd);
	const candidate = pending.candidateId ? store.candidate(pending.candidateId) : null;
	if (
		pending.status !== "pending-approval" ||
		pending.incumbentId !== incumbent.id ||
		pending.evaluatorPublicKey !== keys.publicKey ||
		!pending.signedEvaluation ||
		!candidate
	) {
		throw new Error("pending strategy evaluation mismatch");
	}
	const decisionPreview = decideStrategyPromotion({
		incumbent,
		candidate,
		scope: store.scope,
		signedEvaluation: pending.signedEvaluation,
		evaluatorPublicKey: keys.publicKey,
		policy: DEFAULT_STRATEGY_PROMOTION_POLICY,
	});
	return { ...pending, decisionPreview, evaluatorPublicKey: keys.publicKey };
}

export function rejectPendingStrategyCandidate(
	cwd: string,
	store: RedTeamStrategyStore,
	candidateId: string,
): void {
	const pending = readPendingStrategyCandidate(cwd, store);
	if (!pending || pending.candidateId !== candidateId) {
		throw new Error("pending strategy evaluation mismatch");
	}
	store.recordCandidateReview(
		candidateId,
		"operator-rejected",
		pending.decisionPreview?.reason ?? "operator rejected candidate",
	);
	rmSync(pendingPath(cwd), { force: true });
}

export function evaluatePendingStrategyCandidate(
	cwd: string,
	store: RedTeamStrategyStore,
	minimumTelemetry = 3,
): PendingStrategyEvaluation {
	const incumbent = store.incumbent();
	const telemetryCount = store.telemetry().filter((row) => row.strategyId === incumbent.id).length;
	if (telemetryCount < minimumTelemetry) {
		return { status: "insufficient-telemetry", telemetryCount, incumbentId: incumbent.id };
	}
	const existingPath = pendingPath(cwd);
	const keys = ensureStrategyEvaluatorKeys(cwd);
	if (existsSync(existingPath)) {
		try {
			const existing = readPendingStrategyCandidate(cwd, store);
			if (existing) return existing;
		} catch {
			// Stale, tampered or torn pending state is replaced by a fresh signed evaluation.
		}
		rmSync(existingPath, { force: true });
	}
	const maxHiddenChallengers = 4;
	let lastDecision: ReturnType<typeof decideStrategyPromotion> | undefined;
	for (let attempt = 0; attempt < maxHiddenChallengers; attempt++) {
		const candidate = store.proposeCandidate();
		const signedEvaluation = evaluateHiddenStrategyPair({
			incumbent,
			candidate,
			scope: store.scope,
			privateKeyPem: keys.privateKeyPem,
		});
		const decisionPreview = decideStrategyPromotion({
			incumbent,
			candidate,
			scope: store.scope,
			signedEvaluation,
			evaluatorPublicKey: keys.publicKey,
			policy: DEFAULT_STRATEGY_PROMOTION_POLICY,
		});
		lastDecision = decisionPreview;
		if (decisionPreview.verdict !== "ACCEPT") {
			store.recordCandidateReview(candidate.id, "hidden-rejected", decisionPreview.reason);
			continue;
		}
		const pending: PendingStrategyEvaluation = {
			status: "pending-approval",
			telemetryCount,
			incumbentId: incumbent.id,
			candidateId: candidate.id,
			decisionPreview,
			evaluatorPublicKey: keys.publicKey,
			signedEvaluation,
			attemptedCandidates: attempt + 1,
		};
		const path = pendingPath(cwd);
		const pendingRoot = join(cwd, ".svelka", "redteam");
		mkdirSync(pendingRoot, { recursive: true, mode: 0o700 });
		chmodSync(pendingRoot, 0o700);
		writeFileSync(path, JSON.stringify(pending, null, 2) + "\n", { mode: 0o600 });
		chmodSync(path, 0o600);
		return pending;
	}
	return {
		status: "no-improving-candidate",
		telemetryCount,
		incumbentId: incumbent.id,
		decisionPreview: lastDecision,
		evaluatorPublicKey: keys.publicKey,
		attemptedCandidates: maxHiddenChallengers,
	};
}

export function approvePendingStrategyCandidate(
	cwd: string,
	store: RedTeamStrategyStore,
	candidateId: string,
): ReturnType<RedTeamStrategyStore["promote"]> {
	const path = pendingPath(cwd);
	const pending = readPendingStrategyCandidate(cwd, store);
	if (!pending) throw new Error("no pending strategy evaluation");
	if (pending.candidateId !== candidateId || !pending.signedEvaluation) {
		throw new Error("pending strategy evaluation mismatch");
	}
	if (pending.decisionPreview?.verdict !== "ACCEPT") {
		throw new Error("pending strategy candidate did not pass hidden evaluation");
	}
	const keys = ensureStrategyEvaluatorKeys(cwd);
	const decision = store.promote(
		candidateId,
		pending.signedEvaluation,
		keys.publicKey,
		DEFAULT_STRATEGY_PROMOTION_POLICY,
	);
	if (decision.verdict === "ACCEPT") rmSync(path, { force: true });
	return decision;
}
