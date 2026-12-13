import { expect, test } from "bun:test";
import {
	artifactObjectiveProfile,
	emptyUncertaintyDebt,
	objectiveGate,
	objectiveUtility,
	paretoRelation,
} from "./objectives.ts";

test("critical constraints cannot be bought off by aggregate objective gains", () => {
	const result = objectiveGate({
		deltas: { correctness: 0.5, generalization: 0.4, latency: -100 },
		constraints: [{ name: "recovery", passed: false, critical: true }],
		uncertaintyDebt: emptyUncertaintyDebt(),
		attributionConfidence: 1,
	});
	expect(result.decision).toBe("reject");
});

test("uncertainty debt defers rather than falsely rejecting a promising candidate", () => {
	const result = objectiveGate({
		deltas: { correctness: 0.2, generalization: 0.1 },
		constraints: [],
		uncertaintyDebt: { unverifiedClaims: 0, missingEvidence: 1, skippedChecks: 0, inconclusiveRuns: 0 },
		attributionConfidence: 0.9,
	});
	expect(result.decision).toBe("defer");
});

test("pareto comparison preserves real tradeoffs", () => {
	expect(paretoRelation(
		{ correctness: 0.1, cost: 10 },
		{ correctness: 0.08, cost: 5 },
	)).toBe("tradeoff");
	expect(paretoRelation(
		{ correctness: 0.2, cost: 5 },
		{ correctness: 0.1, cost: 10 },
	)).toBe("dominates");
});

test("presentation artifacts require native structure and editability", () => {
	const profile = artifactObjectiveProfile("presentation");
	expect(profile.required).toContain("editability");
	expect(profile.hardConstraints).toContain("native-structure-preserved");
});


test("heterogeneous cost and complexity scales cannot swamp bounded quality evidence", () => {
	const utility = objectiveUtility({
		correctness: 0.2,
		generalization: 0.1,
		complexity: 100_000,
	});
	expect(utility).not.toBeNull();
	expect(utility!).toBeGreaterThanOrEqual(-1);
	expect(utility!).toBeLessThanOrEqual(1);
});
