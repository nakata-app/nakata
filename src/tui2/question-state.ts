import { prevGraphemeBoundary } from "../utils/intl.ts";
import type { QuestionPrompt } from "./shared/types.ts";

const MAX_FREE_TEXT_CHARS = 64_000;

export interface QuestionState {
	prompt: QuestionPrompt;
	index: number;
	selected: number[];
	freeText: string;
	reviewAnswer: string[] | null;
}

export type QuestionAction =
	| { type: "up" | "down" | "enter" | "escape" | "backspace" | "delete" }
	| { type: "input"; text: string };

export interface QuestionTransition {
	state: QuestionState;
	/** Present when the prompt resolved. An empty array means cancel. */
	resolution?: string[];
}

export function createQuestionState(prompt: QuestionPrompt): QuestionState {
	return {
		prompt,
		index: 0,
		selected: [],
		freeText: "",
		reviewAnswer: null,
	};
}

function labelsFor(state: QuestionState): string[] {
	return state.selected
		.slice()
		.sort((a, b) => a - b)
		.flatMap((index) => state.prompt.options[index]?.label ?? []);
}

function toggleSelected(selected: number[], index: number): number[] {
	return selected.includes(index)
		? selected.filter((value) => value !== index)
		: [...selected, index].sort((a, b) => a - b);
}

/** Remove one user-visible grapheme, matching the main composer semantics. */
function deleteLastGrapheme(text: string): string {
	return text.slice(0, prevGraphemeBoundary(text, text.length));
}

/** Cap hostile/accidental bulk input without cutting a Unicode grapheme in half. */
function boundFreeText(text: string): string {
	if (text.length <= MAX_FREE_TEXT_CHARS) return text;
	const boundary = prevGraphemeBoundary(text, MAX_FREE_TEXT_CHARS + 1);
	return text.slice(0, Math.min(boundary, MAX_FREE_TEXT_CHARS));
}

function finish(state: QuestionState, labels: string[]): QuestionTransition {
	if (state.prompt.skipReview) return { state, resolution: labels };
	return labels.length > 0
		? { state: { ...state, reviewAnswer: labels } }
		: { state, resolution: [] };
}

/** Pure AskUserQuestion state machine. It mirrors the legacy TUI interaction
 * contract without retaining React state or an unbounded event history. */
export function applyQuestionAction(
	state: QuestionState,
	action: QuestionAction,
): QuestionTransition {
	const { prompt } = state;
	if (state.reviewAnswer) {
		if (action.type === "enter") {
			return { state, resolution: state.reviewAnswer.slice() };
		}
		if (action.type === "escape") {
			return { state: { ...state, reviewAnswer: null } };
		}
		return { state };
	}

	const hasFreeRow = prompt.allowFreeText !== false;
	const freeRow = hasFreeRow ? prompt.options.length : -1;
	const maxIndex = Math.max(0, hasFreeRow ? freeRow : prompt.options.length - 1);
	const index = Math.max(0, Math.min(state.index, maxIndex));
	const current = index === state.index ? state : { ...state, index };
	const onFreeRow = hasFreeRow && index === freeRow;

	switch (action.type) {
		case "up":
			return { state: { ...current, index: Math.max(0, index - 1) } };
		case "down":
			return { state: { ...current, index: Math.min(maxIndex, index + 1) } };
		case "escape":
			if (onFreeRow && current.freeText.length > 0) {
				return { state: { ...current, freeText: "" } };
			}
			return { state: current, resolution: [] };
		case "backspace":
		case "delete":
			return onFreeRow
				? { state: { ...current, freeText: deleteLastGrapheme(current.freeText) } }
				: { state: current };
		case "enter": {
			if (onFreeRow) {
				const custom = current.freeText.trim();
				if (!custom) return { state: current };
				return finish(current, [
					...(prompt.multiSelect ? labelsFor(current) : []),
					custom,
				]);
			}
			if (prompt.multiSelect) return finish(current, labelsFor(current));
			const chosen = prompt.options[index]?.label;
			return chosen ? finish(current, [chosen]) : { state: current, resolution: [] };
		}
		case "input": {
			const text = action.text;
			if (text.length === 0) return { state: current };
			if (text === " " && prompt.multiSelect && !onFreeRow) {
				return {
					state: {
						...current,
						selected: toggleSelected(current.selected, index),
					},
				};
			}
			const digit = text.length === 1 ? Number.parseInt(text, 10) : Number.NaN;
			if (!onFreeRow && !Number.isNaN(digit) && digit >= 1) {
				if (hasFreeRow && digit === prompt.options.length + 1) {
					return { state: { ...current, index: freeRow } };
				}
				if (digit <= prompt.options.length) {
					const picked = digit - 1;
					const moved = { ...current, index: picked };
					if (prompt.multiSelect) {
						return {
							state: {
								...moved,
								selected: toggleSelected(current.selected, picked),
							},
						};
					}
					const chosen = prompt.options[picked]?.label;
					return chosen ? finish(moved, [chosen]) : { state: moved };
				}
			}
			return onFreeRow
				? {
						state: {
							...current,
							freeText: boundFreeText(current.freeText + text),
						},
					}
				: { state: current };
		}
	}
}
