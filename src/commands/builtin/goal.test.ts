import { describe, expect, test } from "bun:test";
import {
	buildGoalContinuePrompt,
	buildGoalJudgeMessage,
	formatGoalElapsed,
	formatGoalRecord,
	isGoalClearWord,
	parseGoalVerdict,
} from "./goal.ts";

describe("parseGoalVerdict", () => {
	test("parses the bare JSON object the judge is told to emit", () => {
		expect(parseGoalVerdict('{"ok": true, "reason": "tests pass", "impossible": false}')).toEqual({
			ok: true,
			reason: "tests pass",
			impossible: false,
		});
		expect(parseGoalVerdict('{"ok": false, "reason": "not yet", "impossible": false}')).toEqual({
			ok: false,
			reason: "not yet",
			impossible: false,
		});
	});

	test("parses a fenced json block with surrounding prose", () => {
		const text = 'Here is my assessment:\n```json\n{"ok": true, "reason": "battery green"}\n```\nDone.';
		expect(parseGoalVerdict(text)).toEqual({ ok: true, reason: "battery green", impossible: false });
	});

	test("parses JSON wrapped in prose without a fence", () => {
		const text = 'I conclude {"ok": false, "reason": "one engine unmeasured"} for this check.';
		expect(parseGoalVerdict(text)).toEqual({ ok: false, reason: "one engine unmeasured", impossible: false });
	});

	test("braces inside the reason string do not truncate the object", () => {
		const text = '{"ok": true, "reason": "condition {all engines} met", "impossible": false}';
		expect(parseGoalVerdict(text)?.reason).toBe("condition {all engines} met");
	});

	test("reasoning preamble objects never shadow the final verdict object", () => {
		const text =
			'First consider {"note": "step 1"}. Also {"ok": false, "reason": "draft thought"}. ' +
			'Final answer: {"ok": true, "reason": "condition met", "impossible": false}';
		const verdict = parseGoalVerdict(text);
		expect(verdict).toEqual({ ok: true, reason: "condition met", impossible: false });
	});

	test("missing impossible field defaults to false", () => {
		expect(parseGoalVerdict('{"ok": true, "reason": "met"}')).toEqual({
			ok: true,
			reason: "met",
			impossible: false,
		});
	});

	test("objects without a boolean ok are never verdicts", () => {
		expect(parseGoalVerdict('{"reason": "no ok field"}')).toBeNull();
		expect(parseGoalVerdict('{"ok": "yes", "reason": "ok is a string"}')).toBeNull();
	});

	test("unparseable text returns null so the caller treats it as a judge error", () => {
		expect(parseGoalVerdict("The goal is met, everything passes.")).toBeNull();
		expect(parseGoalVerdict("")).toBeNull();
		expect(parseGoalVerdict("no json here at all")).toBeNull();
		expect(parseGoalVerdict('{"ok": true, "reason": "truncated')).toBeNull();
	});

	test("escaped quotes inside strings survive the brace scan", () => {
		const text = '{"ok": true, "reason": "quote \\" and } brace", "impossible": false}';
		const verdict = parseGoalVerdict(text);
		expect(verdict?.ok).toBe(true);
		expect(verdict?.reason).toContain("}");
	});
});

describe("goal prompt and record helpers", () => {
	test("buildGoalJudgeMessage contains the exact JSON contract", () => {
		const message = buildGoalJudgeMessage("all tests pass");
		expect(message).toContain('"ok": true|false');
		expect(message).toContain('"impossible": true|false');
		expect(message).toContain("all tests pass");
	});

	test("buildGoalContinuePrompt states the condition and pushes continuation", () => {
		const prompt = buildGoalContinuePrompt("all tests pass", "suite red");
		expect(prompt).toContain("NOT met yet");
		expect(prompt).toContain("suite red");
		expect(prompt).toContain("all tests pass");
		expect(prompt).toContain("next concrete step");
	});

	test("isGoalClearWord matches only the exact clear words", () => {
		for (const word of ["clear", "stop", "off", "reset", "none", "cancel"]) {
			expect(isGoalClearWord(word)).toBe(true);
			expect(isGoalClearWord(word.toUpperCase())).toBe(true);
		}
		expect(isGoalClearWord("cleared")).toBe(false);
		expect(isGoalClearWord("")).toBe(false);
	});

	test("formatGoalRecord renders set, clear, and check outcomes", () => {
		expect(formatGoalRecord("set", "cond")).toBe("[goal] set: cond");
		expect(formatGoalRecord("clear", "cond")).toBe("[goal] cleared: cond");
		expect(
			formatGoalRecord("check", "cond", {
				checkNo: 3,
				verdict: { ok: true, reason: "done", impossible: false },
			}),
		).toBe("[goal] check 3: met - done (condition: cond)");
		expect(
			formatGoalRecord("check", "cond", {
				checkNo: 4,
				verdict: { ok: false, reason: "suite red", impossible: false },
			}),
		).toBe("[goal] check 4: not met - suite red (condition: cond)");
		expect(formatGoalRecord("check", "cond", { checkNo: 5, error: "no parsable verdict" })).toBe(
			"[goal] check 5: error - no parsable verdict (condition: cond)",
		);
		const long = "x".repeat(200);
		expect(formatGoalRecord("check", long, { checkNo: 1, error: "boom" })).toContain("...");
	});

	test("formatGoalElapsed renders human durations", () => {
		expect(formatGoalElapsed(59_000)).toBe("59s");
		expect(formatGoalElapsed(192_000)).toBe("3m 12s");
		expect(formatGoalElapsed(7_302_000)).toBe("2h 1m");
	});
});
