import { describe, expect, test } from "bun:test";
import { applyComposerVimAction, type PasteChipSpan } from "./composer-vim-actions.ts";
import type { ComposerEditState } from "./shared/vim.ts";

function makeVimHarness(text: string, cursor = text.length) {
	const input = { text, cursor };
	const editState: ComposerEditState = {
		vimMode: "insert",
		vimOperator: null,
		undoStack: [],
		redoStack: [],
		killRing: "",
	};
	let pasteChips: PasteChipSpan[] = [];
	let selectionCleared = 0;

	return {
		input,
		editState,
		deps: {
			getInput: () => input,
			editState,
			getPasteChips: () => pasteChips,
			setPasteChips: (chips: PasteChipSpan[]) => {
				pasteChips = chips;
			},
			clearSelection: () => {
				selectionCleared += 1;
			},
		},
		get pasteChips() {
			return pasteChips;
		},
		set pasteChips(chips: PasteChipSpan[]) {
			pasteChips = chips;
		},
		get selectionCleared() {
			return selectionCleared;
		},
	};
}

describe("applyComposerVimAction", () => {
	test("handles vim mode/operator transitions, motions, and undo/redo", () => {
		const h = makeVimHarness("hello world", 0);
		applyComposerVimAction({ type: "vim-operator", key: "d" }, h.deps);
		expect(h.editState.vimOperator).toBe("d");

		applyComposerVimAction({ type: "vim-mode", mode: "normal" }, h.deps);
		expect(h.editState.vimMode).toBe("normal");
		expect(h.editState.vimOperator).toBeNull();

		// `dw` deletes word from cursor and pushes undo entry
		applyComposerVimAction({ type: "vim-operator", key: "d" }, h.deps);
		applyComposerVimAction({ type: "vim-motion", key: "w" }, h.deps);
		expect(h.input.text).toBe("world");
		expect(h.editState.vimOperator).toBeNull();

		applyComposerVimAction({ type: "vim-undo" }, h.deps);
		expect(h.input.text).toBe("hello world");

		applyComposerVimAction({ type: "vim-redo" }, h.deps);
		expect(h.input.text).toBe("world");
	});

	test("handles readline delete-word, kill-to-end, kill-to-start, yank, and word-jump", () => {
		const h = makeVimHarness("one two three", 13);

		applyComposerVimAction({ type: "delete-word" }, h.deps);
		expect(h.input.text).toBe("one two ");
		expect(h.editState.killRing).toBe("three");

		applyComposerVimAction({ type: "yank" }, h.deps);
		expect(h.input.text).toBe("one two three");

		applyComposerVimAction({ type: "word-jump", dir: "back" }, h.deps);
		expect(h.input.cursor).toBe(8);

		applyComposerVimAction({ type: "kill-to-end" }, h.deps);
		expect(h.input.text).toBe("one two ");
		expect(h.editState.killRing).toBe("three");

		applyComposerVimAction({ type: "kill-to-start" }, h.deps);
		expect(h.input.text).toBe("");
		expect(h.input.cursor).toBe(0);
		expect(h.selectionCleared).toBeGreaterThanOrEqual(5);
	});
});
