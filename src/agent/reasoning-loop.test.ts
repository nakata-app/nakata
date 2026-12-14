import { describe, expect, test } from "bun:test";
import {
	detectReasoningLoop,
	REASONING_LOOP_REPEATS,
} from "./reasoning-loop.ts";

const INTENT = "Nest tool'unu kullanayim. Ama dikkat: Nest worker'lari read-only.";

describe("detectReasoningLoop", () => {
	test("flags the observed case: one intent sentence 7 times", () => {
		const text = Array(7).fill(INTENT).join(" ");
		const hit = detectReasoningLoop(text);
		expect(hit).not.toBeNull();
		expect(hit!.count).toBe(7);
	});

	test("returns null for varied reasoning with no repeats", () => {
		const text =
			"First I will read the auth module to map the login flow. " +
			"Then I check the session store for expiry handling. " +
			"Finally I compare both against the documented behavior.";
		expect(detectReasoningLoop(text)).toBeNull();
	});

	test("ignores short fragments even when heavily repeated", () => {
		const text = Array(10).fill("ok ok.").join(" ");
		expect(detectReasoningLoop(text)).toBeNull();
	});

	test("matches across case and whitespace differences", () => {
		const variants = [
			"I will scan the auth directory now.",
			"i  will scan the auth directory now.",
			"I WILL SCAN THE AUTH DIRECTORY NOW.",
			"I will scan the auth directory now.",
		];
		expect(detectReasoningLoop(variants.join(" "))!.count).toBe(4);
	});

	test("respects a custom threshold", () => {
		const text = Array(3).fill(INTENT).join(" ");
		expect(detectReasoningLoop(text)).toBeNull();
		expect(detectReasoningLoop(text, 3)!.count).toBe(3);
	});

	test("default threshold is 4", () => {
		expect(REASONING_LOOP_REPEATS).toBe(4);
	});

	test("returns the most repeated sentence on ties by count", () => {
		const text =
			`${Array(5).fill("I will scan the auth directory now.").join(" ")} ` +
			`${Array(6).fill("Then I will summarize the findings for review.").join(" ")}`;
		const hit = detectReasoningLoop(text);
		expect(hit!.count).toBe(6);
		expect(hit!.sentence.toLowerCase()).toContain("summarize");
	});

	test("empty input yields null", () => {
		expect(detectReasoningLoop("")).toBeNull();
		expect(detectReasoningLoop("   ")).toBeNull();
	});

	// Regression: counting occurrences across the WHOLE turn flagged any long
	// reasoning trace that happened to restate its plan sentence four times,
	// and the provider watchdog turned that into "reasoning loop detected" and
	// an aborted turn. Four mentions spread across a long, productive trace are
	// ordinary prose; only a clustered repeat is a spiral.
	test("a plan sentence revisited four times across a long trace is not a loop", () => {
		const filler = (n: number) =>
			`Step ${n}: read module ${n} and compare it against the documented behavior.`;
		const text = [
			"I will scan the auth directory now.",
			...Array.from({ length: 8 }, (_, i) => filler(i)),
			"I will scan the auth directory now.",
			...Array.from({ length: 8 }, (_, i) => filler(i + 8)),
			"I will scan the auth directory now.",
			...Array.from({ length: 8 }, (_, i) => filler(i + 16)),
			"I will scan the auth directory now.",
		].join(" ");
		expect(detectReasoningLoop(text)).toBeNull();
	});

	test("an alternating a-b-a-b spiral still counts as a loop", () => {
		const a = Array(4).fill("I keep reconsidering the same voice routing decision.");
		const b = Array(4).fill("There is still no new evidence for either routing choice.");
		const text = a.flatMap((sentence, i) => [sentence, b[i]]).join(" ");
		const hit = detectReasoningLoop(text);
		expect(hit).not.toBeNull();
		expect(hit!.count).toBe(4);
	});
});
