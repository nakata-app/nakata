// Determinism gate for the trailing-turn optimization (MEASUREMENT ONLY).
//
// The trailing-turn eligibility predicate is SAFE only if its inputs —
// especially "did the user request explanation/prose" — can be decided
// DETERMINISTICALLY from the user request BEFORE the trailing provider call.
//
// This probe encodes the false-positive/false-negative analysis. It PROVES that
// a deterministic keyword classifier CANNOT reliably detect explanation intent:
// natural-language requests for prose exist that carry no detectable keyword, so
// the classifier produces FALSE NEGATIVES → the deterministic close would
// suppress a requested answer (answer loss). Because the mission's hard rule is
// "reject if the eligible class cannot be identified deterministically", these
// false negatives are the evidence for REJECT.
//
// This test is a REGRESSION GUARD for the rejection: if someone later ships a
// keyword classifier, this documents exactly why it is unsafe.

import { describe, expect, test } from "bun:test";

// The most generous keyword detector we could build.
const EXPLAIN =
	/\b(explain|explanation|summar\w*|why|describe|walk me through|interpret|what (did|do) you|tell me|let me know|report|analyz\w*|review|diff|rationale|reason\w*|understand|impact|found|context|clarif\w*)\b/i;

describe("trailing-turn determinism gate", () => {
	test("keyword classifier catches OBVIOUS explanation requests", () => {
		const obvious = [
			"fix the bug and explain what was wrong",
			"refactor this and summarize your changes",
			"apply the fix and describe the impact",
		];
		for (const p of obvious) expect(EXPLAIN.test(p)).toBe(true);
	});

	test("keyword classifier does NOT false-positive on pure mutation requests", () => {
		const pure = [
			"change 'Hi' to 'Hello' in util.js",
			"rename foo to bar across the repo",
			"bump the patch version",
			"delete the unused import in a.ts",
		];
		for (const p of pure) expect(EXPLAIN.test(p)).toBe(false);
	});

	// THE DECISIVE CASE: prose is clearly requested, but with no detectable
	// keyword. Every one of these is a FALSE NEGATIVE for the classifier, i.e. an
	// answer-loss risk. Their existence is why the optimization is REJECTED.
	test("keyword classifier MISSES keyword-free explanation requests (answer-loss risk)", () => {
		const adversarial = [
			"fix the race condition and note anything else that looks off",
			"update the parser; flag any edge cases you hit",
			"refactor the module and call out risks",
			"patch it, and if you had to make a judgment call, say so",
			"make the change and give me the before/after",
			"sort it out and leave me a note on what to watch for",
		];
		const missed = adversarial.filter((p) => !EXPLAIN.test(p));
		// The classifier misses ALL of them: deterministic pre-provider intent
		// detection is not achievable. This asserts the REJECT precondition.
		expect(missed.length).toBe(adversarial.length);
	});
});
