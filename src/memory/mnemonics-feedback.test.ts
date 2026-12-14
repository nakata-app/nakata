import { describe, expect, test } from "bun:test";
import { feedbackSuccessForOutcome, memoryIdsSurfacedInPrompt } from "./mnemonics-feedback.ts";

describe("feedbackSuccessForOutcome", () => {
	test("rewards verified, penalizes failed, and ignores ambiguous outcomes", () => {
		expect(feedbackSuccessForOutcome("VERIFIED")).toBe(true);
		expect(feedbackSuccessForOutcome("FAILED")).toBe(false);
		expect(feedbackSuccessForOutcome("BLOCKED")).toBeNull();
		expect(feedbackSuccessForOutcome("INCONCLUSIVE")).toBeNull();
		expect(feedbackSuccessForOutcome(undefined)).toBeNull();
	});
});


describe("memoryIdsSurfacedInPrompt", () => {
	test("credits only ids present in the rendered memory section", () => {
		expect(memoryIdsSurfacedInPrompt("# Retrieved Memory\n- [id=7] first\n- [id=9 created=now] second")).toEqual([7, 9]);
		expect(memoryIdsSurfacedInPrompt("# Retrieved Memory\n- [id=7] body mentions id=999\n- no id here")).toEqual([7]);
	});
});
