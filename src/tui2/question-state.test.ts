import { describe, expect, test } from "bun:test";
import { applyQuestionAction, createQuestionState } from "./question-state.ts";
import type { QuestionPrompt } from "./shared/types.ts";

function prompt(partial: Partial<QuestionPrompt> = {}): QuestionPrompt {
	return {
		question: "Choose",
		options: [
			{ label: "Alpha", description: "first" },
			{ label: "Beta", description: "second" },
		],
		multiSelect: false,
		resolve: () => {},
		...partial,
	};
}

describe("AskUserQuestion state", () => {
	test("single choice goes through review and Enter confirms", () => {
		let state = createQuestionState(prompt({ allowFreeText: false }));
		state = applyQuestionAction(state, { type: "down" }).state;
		state = applyQuestionAction(state, { type: "enter" }).state;
		expect(state.reviewAnswer).toEqual(["Beta"]);
		expect(applyQuestionAction(state, { type: "enter" }).resolution).toEqual(["Beta"]);
	});

	test("Escape from review edits; Escape from choices cancels", () => {
		let state = createQuestionState(prompt({ allowFreeText: false }));
		state = applyQuestionAction(state, { type: "enter" }).state;
		state = applyQuestionAction(state, { type: "escape" }).state;
		expect(state.reviewAnswer).toBeNull();
		expect(applyQuestionAction(state, { type: "escape" }).resolution).toEqual([]);
	});

	test("multi-select toggles with Space and includes custom text", () => {
		let state = createQuestionState(prompt({ multiSelect: true }));
		state = applyQuestionAction(state, { type: "input", text: " " }).state;
		state = applyQuestionAction(state, { type: "down" }).state;
		state = applyQuestionAction(state, { type: "down" }).state;
		state = applyQuestionAction(state, { type: "input", text: "custom" }).state;
		state = applyQuestionAction(state, { type: "enter" }).state;
		expect(state.reviewAnswer).toEqual(["Alpha", "custom"]);
	});

	test("numeric selection and skipReview resolve immediately", () => {
		const state = createQuestionState(prompt({ skipReview: true }));
		expect(
			applyQuestionAction(state, { type: "input", text: "2" }).resolution,
		).toEqual(["Beta"]);
	});

	test("numeric free-text row, editing, and first Escape clearing match legacy", () => {
		let state = createQuestionState(prompt());
		state = applyQuestionAction(state, { type: "input", text: "3" }).state;
		state = applyQuestionAction(state, { type: "input", text: "xyz" }).state;
		state = applyQuestionAction(state, { type: "backspace" }).state;
		expect(state.freeText).toBe("xy");
		state = applyQuestionAction(state, { type: "escape" }).state;
		expect(state.freeText).toBe("");
		expect(applyQuestionAction(state, { type: "escape" }).resolution).toEqual([]);
	});

	test("free-text deletion removes one complete grapheme", () => {
		let state = createQuestionState(prompt({ options: [], allowFreeText: true }));
		state = applyQuestionAction(state, { type: "input", text: "ok👨‍👩‍👧‍👦" }).state;
		state = applyQuestionAction(state, { type: "backspace" }).state;
		expect(state.freeText).toBe("ok");
		state = applyQuestionAction(state, { type: "input", text: "e\u0301" }).state;
		state = applyQuestionAction(state, { type: "delete" }).state;
		expect(state.freeText).toBe("ok");
	});
});

test("free text is bounded under hostile or accidental input floods", () => {
	const q = prompt({ options: [], allowFreeText: true });
	let state = createQuestionState(q);
	state = applyQuestionAction(state, { type: "input", text: "x".repeat(100_000) }).state;
	expect(state.freeText.length).toBe(64_000);
});

test("free-text cap never cuts a grapheme at the boundary", () => {
	const q = prompt({ options: [], allowFreeText: true });
	let state = createQuestionState(q);
	state = applyQuestionAction(state, {
		type: "input",
		text: `${"x".repeat(63_999)}😀tail`,
	}).state;
	expect(state.freeText).toBe("x".repeat(63_999));
	expect(state.freeText).not.toContain("�");
});
