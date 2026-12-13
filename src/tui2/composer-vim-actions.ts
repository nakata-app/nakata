// Vim & readline composer editing actions extracted from src/tui2/entry.ts
// (`vim-mode`, `vim-motion`, `vim-operator`, `vim-undo`, `vim-redo`,
// `delete-word`, `kill-to-start`, `kill-to-end`, `yank`, `word-jump`).

import {
	type ComposerEditState,
	killToEnd,
	killToStart,
	killWordBefore,
	vimMotion,
	vimRedo,
	vimUndo,
	wordBack,
	wordForward,
	yank,
} from "./shared/vim.ts";
import { shiftPasteChips } from "./view.ts";

export type ComposerVimAction =
	| { type: "vim-mode"; mode: "normal" | "insert" }
	| { type: "vim-motion"; key: string }
	| { type: "vim-operator"; key: string }
	| { type: "vim-undo" }
	| { type: "vim-redo" }
	| { type: "delete-word" }
	| { type: "kill-to-start" }
	| { type: "kill-to-end" }
	| { type: "yank" }
	| { type: "word-jump"; dir: "forward" | "back" };

export interface PasteChipSpan {
	start: number;
	end: number;
	label: string;
}

export interface ComposerVimDeps {
	getInput: () => { text: string; cursor: number };
	editState: ComposerEditState;
	getPasteChips: () => PasteChipSpan[];
	setPasteChips: (chips: PasteChipSpan[]) => void;
	clearSelection: () => void;
}

/** Execute one Vim or readline composer editing action. */
export function applyComposerVimAction(
	action: ComposerVimAction,
	deps: ComposerVimDeps,
): void {
	const input = deps.getInput();
	const { editState } = deps;
	switch (action.type) {
		case "vim-mode":
			editState.vimMode = action.mode;
			editState.vimOperator = null;
			break;
		case "vim-motion": {
			const result = vimMotion(editState, input.text, input.cursor, action.key);
			if (result) {
				input.text = result.text;
				input.cursor = result.cursor;
				editState.vimMode = result.state.vimMode;
				editState.vimOperator = result.state.vimOperator;
				editState.undoStack = result.state.undoStack;
				editState.redoStack = result.state.redoStack;
				editState.killRing = result.state.killRing;
			}
			break;
		}
		case "vim-operator":
			editState.vimOperator = action.key;
			break;
		case "vim-undo": {
			const result = vimUndo(editState, input.text, input.cursor);
			if (result) {
				input.text = result.text;
				input.cursor = result.cursor;
				editState.undoStack = result.state.undoStack;
				editState.redoStack = result.state.redoStack;
				deps.setPasteChips([]);
				deps.clearSelection();
			}
			break;
		}
		case "vim-redo": {
			const result = vimRedo(editState, input.text, input.cursor);
			if (result) {
				input.text = result.text;
				input.cursor = result.cursor;
				editState.undoStack = result.state.undoStack;
				editState.redoStack = result.state.redoStack;
				deps.setPasteChips([]);
				deps.clearSelection();
			}
			break;
		}
		case "delete-word": {
			const r = killWordBefore(input.text, input.cursor);
			editState.killRing = r.killed;
			deps.setPasteChips(shiftPasteChips(deps.getPasteChips(), r.cursor, input.cursor, 0));
			input.text = r.text;
			input.cursor = r.cursor;
			deps.clearSelection();
			break;
		}
		case "kill-to-start": {
			const r = killToStart(input.text, input.cursor);
			editState.killRing = r.killed;
			deps.setPasteChips(shiftPasteChips(deps.getPasteChips(), 0, input.cursor, 0));
			input.text = r.text;
			input.cursor = r.cursor;
			deps.clearSelection();
			break;
		}
		case "kill-to-end": {
			const r = killToEnd(input.text, input.cursor);
			editState.killRing = r.killed;
			deps.setPasteChips(
				shiftPasteChips(deps.getPasteChips(), input.cursor, input.text.length, 0),
			);
			input.text = r.text;
			input.cursor = r.cursor;
			deps.clearSelection();
			break;
		}
		case "yank": {
			const r = yank(input.text, input.cursor, editState.killRing);
			if (r) {
				deps.setPasteChips(
					shiftPasteChips(
						deps.getPasteChips(),
						input.cursor,
						input.cursor,
						editState.killRing!.length,
					),
				);
				input.text = r.text;
				input.cursor = r.cursor;
				deps.clearSelection();
			}
			break;
		}
		case "word-jump": {
			input.cursor =
				action.dir === "forward"
					? wordForward(input.text, input.cursor, false)
					: wordBack(input.text, input.cursor, false);
			deps.clearSelection();
			break;
		}
	}
}
