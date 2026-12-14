export type ObjectiveName =
	| "correctness"
	| "generalization"
	| "robustness"
	| "structure"
	| "editability"
	| "latency"
	| "cost"
	| "complexity"
	| "recovery";

export type ObjectiveVector = Partial<Record<ObjectiveName, number>>;

export interface HardConstraint {
	name: string;
	passed: boolean;
	critical: boolean;
	evidence?: string;
}

export interface UncertaintyDebt {
	unverifiedClaims: number;
	missingEvidence: number;
	skippedChecks: number;
	inconclusiveRuns: number;
}

export interface ObjectiveEvidence {
	deltas: ObjectiveVector;
	constraints: HardConstraint[];
	uncertaintyDebt: UncertaintyDebt;
	attributionConfidence: number;
	profile?: "code" | "presentation" | "document" | "image" | "generic";
}

export type ObjectiveGateDecision = "promote" | "reject" | "defer";
export type ParetoRelation = "dominates" | "dominated" | "equal" | "tradeoff";

const maximize = new Set<ObjectiveName>([
	"correctness", "generalization", "robustness", "structure", "editability", "recovery",
]);
const minimize = new Set<ObjectiveName>(["latency", "cost", "complexity"]);

export function emptyUncertaintyDebt(): UncertaintyDebt {
	return { unverifiedClaims: 0, missingEvidence: 0, skippedChecks: 0, inconclusiveRuns: 0 };
}

export function uncertaintyDebtTotal(debt: UncertaintyDebt): number {
	return debt.unverifiedClaims + debt.missingEvidence + debt.skippedChecks + debt.inconclusiveRuns;
}

export function objectiveGate(evidence: ObjectiveEvidence): { decision: ObjectiveGateDecision; reasons: string[] } {
	const failedCritical = evidence.constraints.filter((constraint) => constraint.critical && !constraint.passed);
	if (failedCritical.length > 0) {
		return {
			decision: "reject",
			reasons: failedCritical.map((constraint) => `critical constraint failed: ${constraint.name}`),
		};
	}
	const reasons: string[] = [];
	if (evidence.constraints.some((constraint) => !constraint.passed)) reasons.push("non-critical constraint remains unresolved");
	if (uncertaintyDebtTotal(evidence.uncertaintyDebt) > 0) reasons.push("uncertainty debt remains");
	if (evidence.attributionConfidence < 0.5) reasons.push("causal attribution confidence is too low");
	if (reasons.length > 0) return { decision: "defer", reasons };

	const correctness = evidence.deltas.correctness;
	const generalization = evidence.deltas.generalization;
	if (correctness !== undefined && correctness <= 0) return { decision: "reject", reasons: ["correctness did not improve"] };
	if (generalization !== undefined && generalization <= 0) return { decision: "reject", reasons: ["held-out generalization did not improve"] };
	return { decision: "promote", reasons: [] };
}

function normalized(name: ObjectiveName, value: number): number {
	return minimize.has(name) ? -value : value;
}

export function objectiveUtility(vector: ObjectiveVector): number | null {
	const values: number[] = [];
	for (const [rawName, rawValue] of Object.entries(vector)) {
		if (!isOptimizedObjective(rawName) || typeof rawValue !== "number" || !Number.isFinite(rawValue)) continue;
		values.push(Math.max(-1, Math.min(1, normalized(rawName, rawValue))));
	}
	return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

export function paretoRelation(left: ObjectiveVector, right: ObjectiveVector): ParetoRelation {
	const names = [...new Set([...Object.keys(left), ...Object.keys(right)])] as ObjectiveName[];
	let leftBetter = false;
	let rightBetter = false;
	for (const name of names) {
		if (!(name in left) || !(name in right)) continue;
		const a = normalized(name, left[name]!);
		const b = normalized(name, right[name]!);
		if (a > b) leftBetter = true;
		if (b > a) rightBetter = true;
	}
	if (!leftBetter && !rightBetter) return "equal";
	if (leftBetter && !rightBetter) return "dominates";
	if (rightBetter && !leftBetter) return "dominated";
	return "tradeoff";
}

export function artifactObjectiveProfile(
	kind: NonNullable<ObjectiveEvidence["profile"]>,
): { required: ObjectiveName[]; hardConstraints: string[] } {
	if (kind === "presentation") {
		return {
			required: ["correctness", "structure", "editability"],
			hardConstraints: ["native-structure-preserved", "no-overflow", "verification-complete"],
		};
	}
	if (kind === "document") {
		return {
			required: ["correctness", "structure", "editability"],
			hardConstraints: ["native-structure-preserved", "verification-complete"],
		};
	}
	if (kind === "image") {
		return { required: ["correctness", "robustness"], hardConstraints: ["verification-complete"] };
	}
	if (kind === "code") {
		return {
			required: ["correctness", "generalization", "recovery"],
			hardConstraints: ["tests-pass", "typecheck-pass", "no-critical-regression", "verification-complete"],
		};
	}
	return { required: ["correctness", "generalization"], hardConstraints: ["verification-complete"] };
}

export function isOptimizedObjective(name: string): name is ObjectiveName {
	return maximize.has(name as ObjectiveName) || minimize.has(name as ObjectiveName);
}
