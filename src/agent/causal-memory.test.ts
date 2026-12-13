import { describe, expect, test } from "bun:test";
import { createCausalMemory, observeCausalTransition } from "./causal-memory.ts";
import type { ProgressState } from "./semantic-progress.ts";

const s = (intent: string, evidence: string, turn: number): ProgressState => ({ turn, intentDigest: intent, evidenceDigest: evidence, productive: true });

describe("causal execution memory", () => {
	test("recognizes a revisited causal state", () => {
		const m = createCausalMemory();
		observeCausalTransition(m, s("A", "1", 1));
		const signal = observeCausalTransition(m, s("A", "1", 2));
		expect(signal.repeatedNode).toBe(true);
		expect(signal.unexplored).toBe(false);
	});

	test("recognizes an A-B-A oscillation", () => {
		const m = createCausalMemory();
		observeCausalTransition(m, s("A", "1", 1));
		observeCausalTransition(m, s("B", "2", 2));
		const signal = observeCausalTransition(m, s("A", "1", 3));
		expect(signal.cycle).toBe(true);
	});

	test("marks a genuinely new branch as unexplored", () => {
		const m = createCausalMemory();
		observeCausalTransition(m, s("A", "1", 1));
		const signal = observeCausalTransition(m, s("B", "2", 2));
		expect(signal.unexplored).toBe(true);
	});
});
