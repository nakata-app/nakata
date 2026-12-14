// Self-contained canonical hashing and paired sign-test selection contracts for RedTeam strategy learning.
import { createHash } from "node:crypto";

class ContractError extends Error {
	constructor(readonly code: string) {
		super(code);
		this.name = "ContractError";
	}
}

function requireThat(ok: unknown, code: string): asserts ok {
	if (!ok) throw new ContractError(code);
}

export function hash(bytes: string | Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

/** Deliberately limited JSON: no getters, class instances, undefined, NaN or prototypes. */
export function canonical(value: unknown): string {
	let nodes = 0;
	let bytes = 0;
	function account(part: string): string {
		bytes += Buffer.byteLength(part);
		requireThat(bytes <= 32 * 1024 * 1024, "JSON_BYTES_LIMIT");
		return part;
	}
	function encode(v: unknown, depth: number): string {
		requireThat(++nodes <= 100_000 && depth <= 32, "JSON_LIMIT");
		if (v === null || typeof v === "boolean") return account(String(v));
		if (typeof v === "number") {
			requireThat(Number.isFinite(v), "NONFINITE_JSON");
			return account(JSON.stringify(v));
		}
		if (typeof v === "string") {
			requireThat(Buffer.byteLength(v) <= 8 * 1024 * 1024, "STRING_LIMIT");
			return account(JSON.stringify(v));
		}
		requireThat(v !== null && typeof v === "object", "NON_JSON_VALUE");
		if (Array.isArray(v)) {
			requireThat(v.length <= 20_000, "ARRAY_LIMIT");
			const props = Object.getOwnPropertyDescriptors(v);
			requireThat(
				Object.getOwnPropertySymbols(v).length === 0 && Object.keys(props).length === v.length + 1,
				"JSON_ARRAY_PROPERTY",
			);
			account(`[]${",".repeat(Math.max(0, v.length - 1))}`);
			const parts: string[] = [];
			for (let i = 0; i < v.length; i++) {
				const prop = props[String(i)];
				requireThat(prop && "value" in prop && prop.enumerable, "JSON_ARRAY_PROPERTY");
				parts.push(encode(prop.value, depth + 1));
			}
			return `[${parts.join(",")}]`;
		}
		requireThat(
			Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null,
			"JSON_PROTOTYPE",
		);
		const props = Object.getOwnPropertyDescriptors(v);
		requireThat(Object.getOwnPropertySymbols(v).length === 0, "JSON_SYMBOL");
		const keys = Object.keys(props).sort();
		account(`{}${",".repeat(Math.max(0, keys.length - 1))}`);
		return `{${keys
			.map((k) => {
				requireThat(
					!["__proto__", "prototype", "constructor"].includes(k) &&
						"value" in props[k]! &&
						props[k]!.enumerable,
					"JSON_PROPERTY",
				);
				const prefix = account(`${JSON.stringify(k)}:`);
				return `${prefix}${encode(props[k]!.value, depth + 1)}`;
			})
			.join(",")}}`;
	}
	return encode(value, 0);
}

export type EvaluationObjective =
	| "correctness"
	| "generalization"
	| "robustness"
	| "structure"
	| "editability"
	| "recovery";

export interface AttemptTicket {
	campaignId: string;
	attemptId: string;
	epoch: number;
	parentDigest: string;
	nextGeneration: number;
	policyDigest: string;
	leaseExpiresAt: number;
}

export interface CampaignPolicy {
	version: 1;
	maxAttempts: number;
	maxAcceptedGenerations: number;
	maxCostMicros: number;
	perAttemptCostMicros: number;
	leaseMs: number;
	deadlineMs: number;
	minimumTasks: number;
	familywiseAlpha: number;
	minimumGain: number;
	evaluationPlanDigest: string;
	performanceTolerance?: number;
	efficiencyAccept?: true;
	exploratoryAdvance?: true;
}

export interface TaskObservation {
	taskId: string;
	baseline: boolean;
	candidate: boolean;
	critical: boolean;
	scoreable: boolean;
	objective?: EvaluationObjective | null;
}

export interface PerformanceMetrics {
	wallTimeMs: number;
	modelCalls: number;
	toolCalls: number;
	duplicateToolCalls: number;
	inputTokens: number | null;
	outputTokens: number | null;
}

export interface EvaluationReceipt {
	version: 2 | 3 | 4;
	ticket: AttemptTicket;
	candidateDigest: string;
	evaluationPlanDigest: string;
	traceDigest: string;
	complete: boolean;
	infrastructureOk: boolean;
	tasks: TaskObservation[];
	performance?: { baseline: PerformanceMetrics; candidate: PerformanceMetrics };
}

export interface SelectionDecision {
	verdict: "ACCEPT" | "ADVANCE" | "REJECT" | "INCONCLUSIVE";
	reason: string;
	taskCount: number;
	meanGain: number | null;
	lowerGainBound: number | null;
	pValue: number | null;
	adjustedAlpha: number | null;
	wins: number;
	losses: number;
	objectiveGains?: Partial<Record<EvaluationObjective, number>>;
	performance?: {
		wallTimeRatio: number;
		modelCallRatio: number;
		toolCallRatio: number;
		duplicateToolCallDelta: number;
		inputTokenRatio: number | null;
		outputTokenRatio: number | null;
	};
}

function objectiveGains(tasks: EvaluationReceipt["tasks"]): Partial<Record<EvaluationObjective, number>> {
	const groups = new Map<EvaluationObjective, typeof tasks>();
	for (const task of tasks) {
		if (!task.scoreable || !task.objective) continue;
		const rows = groups.get(task.objective) ?? [];
		rows.push(task);
		groups.set(task.objective, rows);
	}
	const gains: Partial<Record<EvaluationObjective, number>> = {};
	for (const [objective, rows] of groups) {
		const wins = rows.filter((task) => task.candidate && !task.baseline).length;
		const losses = rows.filter((task) => task.baseline && !task.candidate).length;
		gains[objective] = (wins - losses) / rows.length;
	}
	return gains;
}

function performanceEvidence(receipt: EvaluationReceipt): SelectionDecision["performance"] | undefined {
	const p = receipt.performance;
	if (!p) return undefined;
	const ratio = (candidate: number, baseline: number) =>
		baseline === 0 ? (candidate === 0 ? 1 : Number.POSITIVE_INFINITY) : candidate / baseline;
	return {
		wallTimeRatio: ratio(p.candidate.wallTimeMs, p.baseline.wallTimeMs),
		modelCallRatio: ratio(p.candidate.modelCalls, p.baseline.modelCalls),
		toolCallRatio: ratio(p.candidate.toolCalls, p.baseline.toolCalls),
		duplicateToolCallDelta: p.candidate.duplicateToolCalls - p.baseline.duplicateToolCalls,
		inputTokenRatio:
			p.baseline.inputTokens === null || p.candidate.inputTokens === null
				? null
				: ratio(p.candidate.inputTokens, p.baseline.inputTokens),
		outputTokenRatio:
			p.baseline.outputTokens === null || p.candidate.outputTokens === null
				? null
				: ratio(p.candidate.outputTokens, p.baseline.outputTokens),
	};
}

function logAddExp(a: number, b: number): number {
	if (a === -Infinity) return b;
	if (b === -Infinity) return a;
	const hi = Math.max(a, b);
	return hi + Math.log(Math.exp(a - hi) + Math.exp(b - hi));
}

function logBinomialHalfProbability(n: number, k: number): number {
	const m = Math.min(k, n - k);
	let logChoose = 0;
	for (let i = 1; i <= m; i++) {
		logChoose += Math.log(n - m + i) - Math.log(i);
	}
	return logChoose - n * Math.LN2;
}

function pairedSignPValue(wins: number, losses: number): number {
	const n = wins + losses;
	if (n === 0) return 1;
	let k = wins;
	let logTerm = logBinomialHalfProbability(n, k);
	let logTail = logTerm;
	for (; k < n; k++) {
		logTerm += Math.log(n - k) - Math.log(k + 1);
		logTail = logAddExp(logTail, logTerm);
	}
	return Math.min(1, Math.exp(logTail));
}

export function selectCandidate(receipt: EvaluationReceipt, policy: CampaignPolicy): SelectionDecision {
	const scoreable = receipt.tasks.filter((task) => task.scoreable);
	const n = scoreable.length;
	const missing: SelectionDecision = {
		verdict: "INCONCLUSIVE",
		reason: "INCOMPLETE_EVALUATION",
		taskCount: n,
		meanGain: null,
		lowerGainBound: null,
		pValue: null,
		adjustedAlpha: null,
		wins: 0,
		losses: 0,
	};
	if (!receipt.complete || !receipt.infrastructureOk) return missing;
	const gains = objectiveGains(scoreable);
	const objectiveEvidence = Object.keys(gains).length > 0 ? { objectiveGains: gains } : {};
	const performance = performanceEvidence(receipt);
	const performanceReport = performance ? { performance } : {};
	const tolerance = policy.performanceTolerance ?? 1.1;
	if (
		performance &&
		(performance.wallTimeRatio > tolerance ||
			performance.modelCallRatio > tolerance ||
			performance.toolCallRatio > tolerance ||
			performance.duplicateToolCallDelta > (policy.performanceTolerance === undefined ? 0 : 2) ||
			(performance.inputTokenRatio !== null && performance.inputTokenRatio > tolerance) ||
			(performance.outputTokenRatio !== null && performance.outputTokenRatio > tolerance))
	) {
		return {
			...missing,
			...objectiveEvidence,
			...performanceReport,
			verdict: "REJECT",
			reason: "PERFORMANCE_REGRESSION",
		};
	}
	if (receipt.tasks.some((task) => task.critical && !task.candidate)) {
		return { ...missing, ...objectiveEvidence, verdict: "REJECT", reason: "CRITICAL_REGRESSION" };
	}
	if (n < policy.minimumTasks) {
		return { ...missing, ...objectiveEvidence, reason: "INSUFFICIENT_AUTHORITATIVE_TASKS" };
	}
	const regressedObjectives = Object.entries(gains)
		.filter(
			(entry): entry is [EvaluationObjective, number] =>
				typeof entry[1] === "number" && Number.isFinite(entry[1]) && entry[1] < 0,
		)
		.map(([objective]) => objective);
	if (regressedObjectives.length > 0) {
		return { ...missing, ...objectiveEvidence, verdict: "REJECT", reason: "OBJECTIVE_REGRESSION" };
	}
	const wins = scoreable.filter((task) => task.candidate && !task.baseline).length;
	const losses = scoreable.filter((task) => task.baseline && !task.candidate).length;
	const meanGain = (wins - losses) / n;
	const pValue = pairedSignPValue(wins, losses);
	const adjustedAlpha = policy.familywiseAlpha / policy.maxAttempts;
	const measured = {
		taskCount: n,
		meanGain,
		lowerGainBound: null,
		pValue,
		adjustedAlpha,
		wins,
		losses,
		...objectiveEvidence,
		...performanceReport,
	};
	if (
		policy.efficiencyAccept &&
		wins === 0 &&
		losses === 0 &&
		performance &&
		((performance.inputTokenRatio !== null && performance.inputTokenRatio <= 0.95) ||
			performance.modelCallRatio <= 0.95)
	) {
		return { ...measured, verdict: "ACCEPT", reason: "EFFICIENCY_GAIN_AT_PARITY" };
	}
	if (meanGain <= policy.minimumGain) {
		return { ...measured, verdict: "REJECT", reason: "GAIN_NOT_ESTABLISHED" };
	}
	if (pValue > adjustedAlpha) {
		if (policy.exploratoryAdvance && wins > losses) {
			return { ...measured, verdict: "ADVANCE", reason: "EXPLORATORY_GAIN" };
		}
		return { ...measured, verdict: "REJECT", reason: "PAIRED_SIGNIFICANCE_NOT_ESTABLISHED" };
	}
	return { ...measured, verdict: "ACCEPT", reason: "PAIRED_GAIN_ESTABLISHED" };
}
