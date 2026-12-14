import { describe, expect, test } from "bun:test";
import { reduce, reduceFirst } from "./reducer.ts";
import { newTaskState } from "./state.ts";
import type { SemanticDelta } from "./types.ts";

function delta(over: Partial<SemanticDelta>): SemanticDelta {
	return {
		iterationTypes: [],
		addConstraints: [],
		removeConstraints: [],
		addPreferences: [],
		addNonGoals: [],
		preserve: [],
		currentInstruction: "",
		references: [],
		uncertainties: [],
		confidence: 1,
		...over,
	};
}

const active = (xs: { value: string; supersededBy?: string }[]) =>
	xs.filter((x) => x.supersededBy == null).map((x) => x.value);

describe("reducer — goals vs instructions (§3)", () => {
	test("first message sets the goal", () => {
		const r = reduceFirst(delta({ currentInstruction: "Fix the login bug" }), "m1");
		expect(r.state.goalPrimary).toBe("Fix the login bug");
		expect(r.state.version).toBe(2);
	});

	test("Scenario A: constraint survives an alternative-approach turn", () => {
		let s = reduceFirst(
			delta({
				currentInstruction: "Fix login",
				addConstraints: [{ text: "Do not modify the UI", persistence: "persistent", confidence: 1 }],
			}),
			"m1",
		).state;
		s = reduce(s, delta({ iterationTypes: ["ALTERNATIVE_APPROACH"], currentInstruction: "try another way" }), "m2").state;
		expect(active(s.constraints)).toContain("Do not modify the UI");
		expect(s.goalPrimary).toBe("Fix login");
	});
});

describe("reducer — persistence & override (§6, §7)", () => {
	test("Scenario B: constraint stays active across unrelated iterations", () => {
		let s = reduceFirst(
			delta({ addConstraints: [{ text: "Do not add new dependencies", persistence: "persistent", confidence: 1 }] }),
			"m1",
		).state;
		for (let i = 0; i < 4; i++) {
			s = reduce(s, delta({ currentInstruction: `unrelated step ${i}` }), `m${i + 2}`).state;
		}
		expect(active(s.constraints)).toContain("Do not add new dependencies");
	});

	test("Scenario F: an explicit override supersedes (not deletes) a dependency rule", () => {
		let s = reduceFirst(
			delta({ addConstraints: [{ text: "Do not add new dependencies", persistence: "persistent", confidence: 1 }] }),
			"m1",
		).state;
		s = reduce(s, delta({ iterationTypes: ["REMOVE_CONSTRAINT"], removeConstraints: ["gerekirse zod ekleyebilirsin"] }), "m2").state;
		expect(active(s.constraints)).not.toContain("Do not add new dependencies");
		// Monotonic history (§64): the entry still exists, just superseded.
		expect(s.constraints.some((c) => c.value === "Do not add new dependencies" && c.supersededBy === "m2")).toBe(true);
	});

	test("an unrelated override does NOT nuke a UI protection", () => {
		let s = reduceFirst(
			delta({ addConstraints: [{ text: "Do not modify the UI", persistence: "persistent", confidence: 1 }] }),
			"m1",
		).state;
		s = reduce(s, delta({ iterationTypes: ["REMOVE_CONSTRAINT"], removeConstraints: ["gerekirse zod ekleyebilirsin"] }), "m2").state;
		expect(active(s.constraints)).toContain("Do not modify the UI");
	});
});

describe("reducer — protected success & task boundaries (§14, §32)", () => {
	test("Scenario C: preserve becomes protected behavior", () => {
		const s = reduceFirst(delta({ preserve: ["Loading behavior is accepted"] }), "m1").state;
		expect(active(s.protectedBehavior)).toContain("Loading behavior is accepted");
	});

	test("Scenario G: NEW_TASK does not leak old task-scoped constraints", () => {
		let s = reduceFirst(
			delta({
				currentInstruction: "Fix login",
				addConstraints: [{ text: "Do not modify the UI", persistence: "persistent", confidence: 1 }],
			}),
			"m1",
		).state;
		const oldTaskId = s.taskId;
		s = reduce(s, delta({ iterationTypes: ["NEW_TASK"], goalUpdate: "Add a CSV export feature" }), "m2").state;
		expect(s.taskId).not.toBe(oldTaskId);
		expect(active(s.constraints)).not.toContain("Do not modify the UI");
		expect(s.goalPrimary).toBe("Add a CSV export feature");
	});

	test("versions increment monotonically", () => {
		let s = newTaskState("g");
		const v0 = s.version;
		s = reduce(s, delta({ currentInstruction: "x" }), "m1").state;
		s = reduce(s, delta({ currentInstruction: "y" }), "m2").state;
		expect(s.version).toBe(v0 + 2);
		expect(s.previousVersion).toBe(v0 + 1);
	});
});
