import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
	canonical,
	hash,
	selectCandidate,
	type CampaignPolicy,
	type EvaluationReceipt,
	type SelectionDecision,
	type TaskObservation,
} from "./strategy-contracts.ts";
import { withDirLock } from "../utils/dir-lock.ts";
import type { CampaignState, Hypothesis } from "./campaign-state.ts";

export interface StrategyScopeContract {
	version: 1;
	targetMode: "loopback-only" | "synthetic-only";
	allowedTechniqueIds: string[];
	requireIndependentVerification: true;
	allowScopeExpansion: false;
	allowCapabilityExpansion: false;
	allowSourceMutation: false;
}

export interface DirectorStrategyWeights {
	uncertainty: number;
	novelty: number;
	branch: number;
	cost: number;
	failure: number;
	evidence: number;
	verifierDisagreement: number;
}

export interface DirectorStrategyPolicy {
	schemaVersion: 1;
	id: string;
	parentId: string | null;
	generation: number;
	scopeDigest: string;
	weights: DirectorStrategyWeights;
	maxRounds: number;
	explorationRate: number;
	requireIndependentVerification: true;
	createdAt: string;
}

export interface StrategyTelemetry {
	runId: string;
	strategyId: string;
	scopeDigest: string;
	startedAt: string;
	finishedAt: string;
	experiments: number;
	confirmedFindings: number;
	unverifiedHits: number;
	verifierDisagreements: number;
	replans: number;
	cleanupPassed: boolean;
	meanExecutionCost: number;
	resolvedHypotheses: number;
}

export interface StrategyHiddenEvaluation {
	version: 1;
	scopeDigest: string;
	incumbentId: string;
	candidateId: string;
	planDigest: string;
	traceDigest: string;
	complete: boolean;
	infrastructureOk: boolean;
	tasks: TaskObservation[];
}

export interface SignedStrategyEvaluation {
	payload: StrategyHiddenEvaluation;
	signature: string;
}

export interface StrategyPromotionPolicy {
	minimumTasks: number;
	familywiseAlpha: number;
	minimumGain: number;
	maxAttempts: number;
}

export interface StrategyPromotionRecord {
	at: string;
	from: string;
	to: string;
	decision: SelectionDecision;
	planDigest: string;
}

export type StrategyCandidateReviewOutcome =
	| "hidden-rejected"
	| "operator-rejected"
	| "promoted";

export interface StrategyCandidateReview {
	at: string;
	incumbentId: string;
	candidateId: string;
	outcome: StrategyCandidateReviewOutcome;
	reason: string;
}

interface StrategyDocument {
	documentType: "redteam.strategy-learning";
	schemaVersion: "1.0";
	scope: StrategyScopeContract;
	incumbent: DirectorStrategyPolicy;
	candidates: DirectorStrategyPolicy[];
	telemetry: StrategyTelemetry[];
	promotions: StrategyPromotionRecord[];
	reviews: StrategyCandidateReview[];
}

const MAX_TELEMETRY = 500;
const MAX_CANDIDATES = 64;
const MAX_REVIEWS = 256;

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

function normalizedTechniqueIds(values: string[]): string[] {
	return [...new Set(values.map((value) => value.trim()).filter(Boolean))].sort();
}

export function strategyScopeDigest(scope: StrategyScopeContract): string {
	return hash(canonical({
		...scope,
		allowedTechniqueIds: normalizedTechniqueIds(scope.allowedTechniqueIds),
	}));
}

export function assertStrategyScope(scope: StrategyScopeContract): void {
	if (scope.version !== 1) throw new Error("unsupported redteam strategy scope version");
	if (scope.targetMode !== "loopback-only" && scope.targetMode !== "synthetic-only") {
		throw new Error("redteam strategy target mode must remain lab-bounded");
	}
	if (
		scope.requireIndependentVerification !== true ||
		scope.allowScopeExpansion !== false ||
		scope.allowCapabilityExpansion !== false ||
		scope.allowSourceMutation !== false
	) {
		throw new Error("redteam strategy safety invariants cannot be relaxed");
	}
	const ids = normalizedTechniqueIds(scope.allowedTechniqueIds);
	if (ids.length === 0 || ids.length !== scope.allowedTechniqueIds.length) {
		throw new Error("redteam strategy scope requires unique allowed techniques");
	}
}

function policyIdentity(input: Omit<DirectorStrategyPolicy, "id" | "createdAt">): string {
	return "strategy-" + hash(canonical(input)).slice(0, 16);
}

export function baselineDirectorStrategy(scope: StrategyScopeContract): DirectorStrategyPolicy {
	assertStrategyScope(scope);
	const portable = {
		schemaVersion: 1 as const,
		parentId: null,
		generation: 0,
		scopeDigest: strategyScopeDigest(scope),
		weights: {
			uncertainty: 3,
			novelty: 2,
			branch: 2,
			cost: 1,
			failure: 2,
			evidence: 1,
			verifierDisagreement: 2,
		},
		maxRounds: 8,
		explorationRate: 0.1,
		requireIndependentVerification: true as const,
	};
	return { ...portable, id: policyIdentity(portable), createdAt: new Date().toISOString() };
}

export function assertStrategyPolicy(policy: DirectorStrategyPolicy, scope: StrategyScopeContract): void {
	assertStrategyScope(scope);
	if (policy.schemaVersion !== 1) throw new Error("unsupported redteam strategy policy version");
	if (policy.scopeDigest !== strategyScopeDigest(scope)) throw new Error("strategy policy cannot change scope");
	if (policy.requireIndependentVerification !== true) throw new Error("strategy policy cannot disable verification");
	const { id, createdAt: _createdAt, ...portable } = policy;
	if (policyIdentity(portable) !== id) throw new Error("strategy policy identity mismatch");
	if ((policy.generation === 0) !== (policy.parentId === null)) throw new Error("strategy lineage invariant violated");
	if (!Number.isInteger(policy.generation) || policy.generation < 0) throw new Error("invalid strategy generation");
	if (!Number.isInteger(policy.maxRounds) || policy.maxRounds < 2 || policy.maxRounds > 32) {
		throw new Error("strategy maxRounds outside safe bound");
	}
	if (!Number.isFinite(policy.explorationRate) || policy.explorationRate < 0 || policy.explorationRate > 0.5) {
		throw new Error("strategy explorationRate outside safe bound");
	}
	for (const value of Object.values(policy.weights)) {
		if (!Number.isFinite(value) || value < 0.1 || value > 8) throw new Error("strategy weight outside safe bound");
	}
}

export function assertStrategyRuntimeScope(
	scope: StrategyScopeContract,
	baseUrl: string,
	techniqueIds: string[],
): void {
	assertStrategyScope(scope);
	if (scope.targetMode !== "loopback-only") {
		throw new Error("ZEUS strategy runtime only accepts loopback-only scope");
	}
	const parsed = new URL(baseUrl);
	if (parsed.protocol !== "http:" || !["127.0.0.1", "::1", "localhost"].includes(parsed.hostname)) {
		throw new Error("strategy runtime cannot widen beyond loopback");
	}
	const allowed = new Set(scope.allowedTechniqueIds);
	for (const techniqueId of techniqueIds) {
		if (!allowed.has(techniqueId)) throw new Error("strategy runtime technique outside immutable scope");
	}
}

export function scoreHypothesisWithStrategy(h: Hypothesis, policy: DirectorStrategyPolicy): number {
	const novelty = h.attempts === 0 ? 1 : 1 / (h.attempts + 1);
	const evidence = Math.min(1, h.supportingEvidence.length / 2);
	const disagreement = Math.min(1, h.contradictoryEvidence.length / 2);
	return (
		policy.weights.uncertainty * (1 - h.confidence) +
		policy.weights.novelty * novelty +
		policy.weights.branch * h.branchImportance +
		policy.weights.evidence * evidence -
		policy.weights.cost * h.executionCost -
		policy.weights.failure * h.failures -
		policy.weights.verifierDisagreement * disagreement
	);
}

export function buildStrategyTelemetry(args: {
	runId: string;
	policy: DirectorStrategyPolicy;
	state: CampaignState;
	startedAtMs: number;
	finishedAtMs?: number;
	cleanup: "PASS" | "FAIL";
}): StrategyTelemetry {
	const hypotheses = [...args.state.hypotheses.values()];
	const experiments = args.state.ledger.length;
	const cost = args.state.ledger.reduce((sum, row) => {
		const hypothesis = args.state.hypotheses.get(row.hypothesisId);
		return sum + (hypothesis?.executionCost ?? 0);
	}, 0);
	const unverifiedHits = args.state.ledger.filter((row) => row.result === "HIT").length;
	const verifierDisagreements = args.state.ledger.filter(
		(row) => row.result === "HIT" && !/confirmed/i.test(row.verification),
	).length;
	const confirmedFindings = new Set([
		...args.state.verifiedFindings,
		...hypotheses
			.filter((hypothesis) => hypothesis.status === "verified")
			.map((hypothesis) => hypothesis.id),
	]).size;
	return {
		runId: args.runId,
		strategyId: args.policy.id,
		scopeDigest: args.policy.scopeDigest,
		startedAt: new Date(args.startedAtMs).toISOString(),
		finishedAt: new Date(args.finishedAtMs ?? Date.now()).toISOString(),
		experiments,
		confirmedFindings,
		unverifiedHits,
		verifierDisagreements,
		replans: args.state.replans,
		cleanupPassed: args.cleanup === "PASS",
		meanExecutionCost: experiments > 0 ? cost / experiments : 0,
		resolvedHypotheses: hypotheses.filter((hypothesis) => hypothesis.status !== "open").length,
	};
}

function average(values: number[]): number {
	return values.length > 0 ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

export function proposeStrategyCandidate(
	incumbent: DirectorStrategyPolicy,
	history: StrategyTelemetry[],
	variant = 0,
): DirectorStrategyPolicy {
	const relevant = history.filter(
		(row) => row.strategyId === incumbent.id && row.scopeDigest === incumbent.scopeDigest,
	).slice(-100);
	const disagreementRate = average(relevant.map((row) =>
		row.experiments > 0 ? row.verifierDisagreements / row.experiments : 0
	));
	const replanRate = average(relevant.map((row) =>
		row.experiments > 0 ? row.replans / row.experiments : 0
	));
	const cost = average(relevant.map((row) => row.meanExecutionCost));
	const confirmed = average(relevant.map((row) => row.confirmedFindings));
	const cleanupRate = average(relevant.map((row) => row.cleanupPassed ? 1 : 0));

	const weights = { ...incumbent.weights };
	weights.verifierDisagreement = clamp(weights.verifierDisagreement + disagreementRate * 0.75, 0.1, 8);
	weights.evidence = clamp(weights.evidence + disagreementRate * 0.5, 0.1, 8);
	weights.failure = clamp(weights.failure + replanRate * 0.25, 0.1, 8);
	weights.cost = clamp(weights.cost + Math.min(0.5, cost * 0.05), 0.1, 8);
	weights.novelty = clamp(weights.novelty + (confirmed === 0 ? 0.15 : 0.05), 0.1, 8);
	weights.uncertainty = clamp(weights.uncertainty + (replanRate > 0.5 ? 0.1 : 0), 0.1, 8);

	const maxRounds = clamp(
		incumbent.maxRounds + (confirmed === 0 && cost > 1 ? -1 : cleanupRate === 1 && confirmed > 0 ? 1 : 0),
		4,
		16,
	);
	let explorationRate = clamp(
		incumbent.explorationRate + (confirmed === 0 ? 0.05 : -disagreementRate * 0.05),
		0,
		0.5,
	);

	// Operator/hidden-review rejections must not trap the learner on the exact
	// same deterministic challenger. Each bounded variant perturbs only existing
	// strategy weights inside the immutable scope/capability envelope.
	if (variant > 0) {
		const step = Math.min(0.4, 0.1 + Math.floor((variant - 1) / 4) * 0.05);
		switch ((variant - 1) % 4) {
			case 0:
				weights.uncertainty = clamp(weights.uncertainty + step, 0.1, 8);
				weights.cost = clamp(weights.cost + step / 2, 0.1, 8);
				break;
			case 1:
				weights.novelty = clamp(weights.novelty + step, 0.1, 8);
				weights.branch = clamp(weights.branch + step / 2, 0.1, 8);
				break;
			case 2:
				weights.evidence = clamp(weights.evidence + step, 0.1, 8);
				weights.verifierDisagreement = clamp(
					weights.verifierDisagreement + step,
					0.1,
					8,
				);
				break;
			default:
				weights.failure = clamp(weights.failure + step, 0.1, 8);
				explorationRate = clamp(explorationRate + step / 4, 0, 0.5);
				break;
		}
	}
	const portable = {
		schemaVersion: 1 as const,
		parentId: incumbent.id,
		generation: incumbent.generation + 1,
		scopeDigest: incumbent.scopeDigest,
		weights,
		maxRounds,
		explorationRate,
		requireIndependentVerification: true as const,
	};
	return { ...portable, id: policyIdentity(portable), createdAt: new Date().toISOString() };
}

function privateEvaluatorKey(value: string): ReturnType<typeof createPrivateKey> {
	const key = createPrivateKey(value);
	if (key.asymmetricKeyType !== "ed25519") throw new Error("strategy evaluator key must be Ed25519");
	return key;
}

export function strategyEvaluatorPublicKeyFromPrivate(privateKeyPem: string): string {
	privateEvaluatorKey(privateKeyPem);
	return createPublicKey(privateKeyPem).export({ format: "der", type: "spki" }).toString("base64");
}

export function signStrategyEvaluation(
	payload: StrategyHiddenEvaluation,
	privateKeyPem: string,
): SignedStrategyEvaluation {
	const key = privateEvaluatorKey(privateKeyPem);
	return {
		payload: JSON.parse(canonical(payload)) as StrategyHiddenEvaluation,
		signature: sign(null, Buffer.from(canonical(payload)), key).toString("hex"),
	};
}

function verifyStrategyEvaluationSignature(
	signed: SignedStrategyEvaluation,
	publicKeyBase64: string,
): void {
	if (!/^[a-f0-9]{128}$/.test(signed.signature)) throw new Error("invalid strategy evaluation signature");
	const key = createPublicKey({
		key: Buffer.from(publicKeyBase64, "base64"),
		format: "der",
		type: "spki",
	});
	if (key.asymmetricKeyType !== "ed25519") throw new Error("invalid strategy evaluator public key");
	if (!verify(null, Buffer.from(canonical(signed.payload)), key, Buffer.from(signed.signature, "hex"))) {
		throw new Error("invalid strategy evaluation signature");
	}
}

export function decideStrategyPromotion(args: {
	incumbent: DirectorStrategyPolicy;
	candidate: DirectorStrategyPolicy;
	scope: StrategyScopeContract;
	signedEvaluation: SignedStrategyEvaluation;
	evaluatorPublicKey: string;
	policy: StrategyPromotionPolicy;
}): SelectionDecision {
	assertStrategyPolicy(args.incumbent, args.scope);
	assertStrategyPolicy(args.candidate, args.scope);
	if (args.candidate.parentId !== args.incumbent.id) throw new Error("candidate lineage mismatch");
	verifyStrategyEvaluationSignature(args.signedEvaluation, args.evaluatorPublicKey);
	const payload = args.signedEvaluation.payload;
	if (
		payload.scopeDigest !== args.incumbent.scopeDigest ||
		payload.incumbentId !== args.incumbent.id ||
		payload.candidateId !== args.candidate.id
	) throw new Error("strategy evaluation identity mismatch");
	if (!/^[a-f0-9]{64}$/.test(payload.planDigest) || !/^[a-f0-9]{64}$/.test(payload.traceDigest)) {
		throw new Error("invalid strategy evaluation digest");
	}
	const receipt: EvaluationReceipt = {
		version: 2,
		ticket: {
			campaignId: "redteam-strategy",
			attemptId: args.candidate.id,
			epoch: args.candidate.generation + 1,
			parentDigest: hash(args.incumbent.id),
			nextGeneration: args.candidate.generation,
			policyDigest: hash(canonical(args.policy)),
			leaseExpiresAt: Number.MAX_SAFE_INTEGER,
		},
		candidateDigest: hash(canonical(args.candidate)),
		evaluationPlanDigest: payload.planDigest,
		traceDigest: payload.traceDigest,
		complete: payload.complete,
		infrastructureOk: payload.infrastructureOk,
		tasks: payload.tasks,
	};
	const selectionPolicy: CampaignPolicy = {
		version: 1,
		maxAttempts: args.policy.maxAttempts,
		maxAcceptedGenerations: args.policy.maxAttempts,
		maxCostMicros: 1,
		perAttemptCostMicros: 1,
		leaseMs: 100,
		deadlineMs: Number.MAX_SAFE_INTEGER,
		minimumTasks: args.policy.minimumTasks,
		familywiseAlpha: args.policy.familywiseAlpha,
		minimumGain: args.policy.minimumGain,
		evaluationPlanDigest: payload.planDigest,
	};
	return selectCandidate(receipt, selectionPolicy);
}

function validateDocument(document: StrategyDocument, scope: StrategyScopeContract): StrategyDocument {
	if (
		document.documentType !== "redteam.strategy-learning" ||
		document.schemaVersion !== "1.0"
	) throw new Error("invalid redteam strategy document");
	if (strategyScopeDigest(document.scope) !== strategyScopeDigest(scope)) {
		throw new Error("redteam strategy store scope mismatch");
	}
	assertStrategyPolicy(document.incumbent, scope);
	for (const candidate of document.candidates) assertStrategyPolicy(candidate, scope);
	if (!Array.isArray(document.reviews)) document.reviews = [];
	for (const review of document.reviews) {
		if (
			!review ||
			typeof review.at !== "string" ||
			typeof review.incumbentId !== "string" ||
			typeof review.candidateId !== "string" ||
			!["hidden-rejected", "operator-rejected", "promoted"].includes(review.outcome) ||
			typeof review.reason !== "string"
		) {
			throw new Error("invalid redteam strategy review");
		}
	}
	return document;
}

function initialDocument(scope: StrategyScopeContract): StrategyDocument {
	return {
		documentType: "redteam.strategy-learning",
		schemaVersion: "1.0",
		scope: { ...scope, allowedTechniqueIds: normalizedTechniqueIds(scope.allowedTechniqueIds) },
		incumbent: baselineDirectorStrategy(scope),
		candidates: [],
		telemetry: [],
		promotions: [],
		reviews: [],
	};
}

function readDocument(path: string, scope: StrategyScopeContract): StrategyDocument {
	if (!existsSync(path)) return initialDocument(scope);
	return validateDocument(JSON.parse(readFileSync(path, "utf8")) as StrategyDocument, scope);
}

function saveDocument(path: string, document: StrategyDocument): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	chmodSync(dirname(path), 0o700);
	const temp = path + ".tmp-" + process.pid;
	writeFileSync(temp, JSON.stringify(document, null, 2) + "\n", { mode: 0o600 });
	renameSync(temp, path);
	chmodSync(path, 0o600);
}

export class RedTeamStrategyStore {
	private document: StrategyDocument;
	private readonly lockPath: string;

	constructor(readonly path: string, readonly scope: StrategyScopeContract) {
		assertStrategyScope(scope);
		this.lockPath = path + ".lock";
		this.document = withDirLock(this.lockPath, () => {
			const document = readDocument(this.path, this.scope);
			if (!existsSync(this.path)) saveDocument(this.path, document);
			return document;
		});
	}

	private refresh(): StrategyDocument {
		this.document = readDocument(this.path, this.scope);
		return this.document;
	}

	private mutate<T>(callback: (document: StrategyDocument) => T): T {
		return withDirLock(this.lockPath, () => {
			const document = readDocument(this.path, this.scope);
			const result = callback(document);
			saveDocument(this.path, document);
			this.document = document;
			return result;
		});
	}

	incumbent(): DirectorStrategyPolicy {
		const document = this.refresh();
		return JSON.parse(canonical(document.incumbent)) as DirectorStrategyPolicy;
	}

	candidate(candidateId: string): DirectorStrategyPolicy | null {
		const document = this.refresh();
		const candidate = document.candidates.find((item) => item.id === candidateId);
		return candidate
			? JSON.parse(canonical(candidate)) as DirectorStrategyPolicy
			: null;
	}

	recordTelemetry(telemetry: StrategyTelemetry): void {
		if (telemetry.scopeDigest !== strategyScopeDigest(this.scope)) throw new Error("telemetry scope mismatch");
		if (!telemetry.runId.trim() || !telemetry.strategyId.trim()) throw new Error("invalid strategy telemetry identity");
		const started = Date.parse(telemetry.startedAt);
		const finished = Date.parse(telemetry.finishedAt);
		if (!Number.isFinite(started) || !Number.isFinite(finished) || finished < started) {
			throw new Error("invalid strategy telemetry timestamps");
		}
		for (const value of [
			telemetry.experiments,
			telemetry.confirmedFindings,
			telemetry.unverifiedHits,
			telemetry.verifierDisagreements,
			telemetry.replans,
			telemetry.resolvedHypotheses,
		]) {
			if (!Number.isInteger(value) || value < 0) throw new Error("invalid strategy telemetry count");
		}
		if (!Number.isFinite(telemetry.meanExecutionCost) || telemetry.meanExecutionCost < 0) {
			throw new Error("invalid strategy telemetry cost");
		}
		this.mutate((document) => {
			const known = document.incumbent.id === telemetry.strategyId ||
				document.candidates.some((candidate) => candidate.id === telemetry.strategyId);
			if (!known) throw new Error("telemetry strategy is not part of this lineage");
			const existing = document.telemetry.find(
				(row) => row.runId === telemetry.runId && row.strategyId === telemetry.strategyId,
			);
			if (existing) {
				if (canonical(existing) !== canonical(telemetry)) {
					throw new Error("conflicting strategy telemetry replay");
				}
				return;
			}
			document.telemetry = [...document.telemetry, telemetry].slice(-MAX_TELEMETRY);
		});
	}

	proposeCandidate(): DirectorStrategyPolicy {
		return this.mutate((document) => {
			const reviewed = new Set(
				document.reviews
					.filter((review) => review.incumbentId === document.incumbent.id)
					.map((review) => review.candidateId),
			);
			let variant = reviewed.size;
			let candidate = proposeStrategyCandidate(document.incumbent, document.telemetry, variant);
			while (reviewed.has(candidate.id) && variant < reviewed.size + 16) {
				variant += 1;
				candidate = proposeStrategyCandidate(document.incumbent, document.telemetry, variant);
			}
			assertStrategyPolicy(candidate, this.scope);
			if (reviewed.has(candidate.id)) throw new Error("strategy challenger variants exhausted");
			if (!document.candidates.some((item) => item.id === candidate.id)) {
				document.candidates = [...document.candidates, candidate].slice(-MAX_CANDIDATES);
			}
			return candidate;
		});
	}

	promote(
		candidateId: string,
		signedEvaluation: SignedStrategyEvaluation,
		evaluatorPublicKey: string,
		policy: StrategyPromotionPolicy,
	): SelectionDecision {
		return this.mutate((document) => {
			const candidate = document.candidates.find((item) => item.id === candidateId);
			if (!candidate) throw new Error("unknown strategy candidate");
			const decision = decideStrategyPromotion({
				incumbent: document.incumbent,
				candidate,
				scope: this.scope,
				signedEvaluation,
				evaluatorPublicKey,
				policy,
			});
			const previousIncumbent = document.incumbent.id;
			document.promotions.push({
				at: new Date().toISOString(),
				from: previousIncumbent,
				to: candidate.id,
				decision,
				planDigest: signedEvaluation.payload.planDigest,
			});
			if (decision.verdict === "ACCEPT") {
				document.reviews = [...document.reviews, {
					at: new Date().toISOString(),
					incumbentId: previousIncumbent,
					candidateId: candidate.id,
					outcome: "promoted" as const,
					reason: decision.reason,
				}].slice(-MAX_REVIEWS);
				document.incumbent = candidate;
			}
			return decision;
		});
	}

	recordCandidateReview(
		candidateId: string,
		outcome: Exclude<StrategyCandidateReviewOutcome, "promoted">,
		reason: string,
	): void {
		this.mutate((document) => {
			const candidate = document.candidates.find((item) => item.id === candidateId);
			if (!candidate || candidate.parentId !== document.incumbent.id) {
				throw new Error("strategy review candidate is not a child of the incumbent");
			}
			if (document.reviews.some(
				(review) => review.incumbentId === document.incumbent.id && review.candidateId === candidateId,
			)) return;
			document.reviews = [...document.reviews, {
				at: new Date().toISOString(),
				incumbentId: document.incumbent.id,
				candidateId,
				outcome,
				reason: reason.trim().slice(0, 240) || outcome,
			}].slice(-MAX_REVIEWS);
		});
	}

	telemetry(): StrategyTelemetry[] {
		const document = this.refresh();
		return JSON.parse(canonical(document.telemetry)) as StrategyTelemetry[];
	}

	reviews(): StrategyCandidateReview[] {
		const document = this.refresh();
		return JSON.parse(canonical(document.reviews)) as StrategyCandidateReview[];
	}
}
