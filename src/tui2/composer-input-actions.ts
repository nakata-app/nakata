// Interactive composer input controller extracted from src/tui2/entry.ts.
// Encapsulates composer selection anchor, collapsed-paste chips, input-limit
// warning latch, fleet-worker focus cycling on empty-input arrows, and the
// 3-stage timed Esc-press state machine. Deduplicates selection replacement
// and paste-chip shifting across `insert` and `paste`.

import type { TurnState } from "../interactive-core/turn-state.ts";
import type { InputState } from "./input-state.ts";
import { MAX_INPUT_CHARS } from "./limits.ts";
import { decidePasteChip, type FleetGroupView, shiftPasteChips } from "./view.ts";

export interface PasteChip {
	start: number;
	end: number;
	label: string;
}

export interface ComposerInputDeps {
	input: InputState;
	attachDroppedPaths: (text: string) => string;
	isImageWizardOpen: () => boolean;
	appendWizardPaste: (text: string) => void;
	getFleetGroups: () => readonly FleetGroupView[];
	getFleetFocus: () => number | null;
	setFleetFocus: (focus: number | null) => void;
	setTranscriptScroll: (next: number) => void;
	isBusy: () => boolean;
	isPttBusy: () => boolean;
	pttCancelRecording: () => void;
	abortTurn: () => void;
	turnState: Pick<TurnState, "apply" | "dismissLastCommandOutput">;
	requestRender: () => void;
	now?: () => number;
}

export interface ComposerInputController {
	insert: (text: string) => void;
	paste: (text: string) => void;
	moveCursor: (dir: "left" | "right") => void;
	cursorHome: () => void;
	cursorEnd: () => void;
	extendSelection: (dir: "left" | "right" | "home" | "end") => void;
	escPress: () => void;
	resetEsc: () => void;
	clearDraft: () => void;
	stepHistory: (dir: "prev" | "next") => void;
	getSelAnchor: () => number | null;
	setSelAnchor: (anchor: number | null) => void;
	clearSelection: () => void;
	getSelectionSpan: () => { start: number; end: number } | null;
	getPasteChips: () => PasteChip[];
	setPasteChips: (chips: PasteChip[]) => void;
	clearPasteChips: () => void;
	clearSelectionAndPasteChips: () => void;
	getInputLimitWarned: () => boolean;
	setInputLimitWarned: (warned: boolean) => void;
}

export function createComposerInputController(
	deps: ComposerInputDeps,
): ComposerInputController {
	const now = deps.now ?? Date.now;
	let escCount = 0;
	let escAt = 0;
	let selAnchor: number | null = null;
	let inputLimitWarned = false;
	let pasteChips: PasteChip[] = [];
	let pasteChipCounter = 0;

	const clearDraft = (): void => {
		deps.input.text = "";
		deps.input.cursor = 0;
		pasteChips = [];
		selAnchor = null;
	};

	const resetEsc = (): void => {
		escCount = 0;
		escAt = 0;
	};

	const spliceIntoInput = (inserted: string): number => {
		let insStart = deps.input.cursor;
		let insEnd = deps.input.cursor;
		if (selAnchor !== null) {
			insStart = Math.min(selAnchor, deps.input.cursor);
			insEnd = Math.max(selAnchor, deps.input.cursor);
			deps.input.text = deps.input.text.slice(0, insStart) + deps.input.text.slice(insEnd);
			deps.input.cursor = insStart;
			pasteChips = shiftPasteChips(pasteChips, insStart, insEnd, 0);
			selAnchor = null;
			insEnd = insStart;
		}
		deps.input.text =
			deps.input.text.slice(0, insStart) + inserted + deps.input.text.slice(insEnd);
		deps.input.cursor = insStart + inserted.length;
		pasteChips = shiftPasteChips(pasteChips, insStart, insEnd, inserted.length);
		return insStart;
	};

	const insert = (rawText: string): void => {
		const inserted = deps.attachDroppedPaths(rawText);
		if (deps.input.text.length + inserted.length > MAX_INPUT_CHARS) {
			if (!inputLimitWarned) {
				inputLimitWarned = true;
				deps.turnState.apply({
					type: "system",
					content: `Composer limit reached (${MAX_INPUT_CHARS} characters).`,
					isError: true,
				});
			}
			return;
		}
		escCount = 0;
		spliceIntoInput(inserted);
	};

	const paste = (rawText: string): void => {
		if (deps.isImageWizardOpen()) {
			deps.appendWizardPaste(rawText);
			deps.requestRender();
			return;
		}
		const inserted = deps.attachDroppedPaths(rawText);
		if (deps.input.text.length + inserted.length > MAX_INPUT_CHARS) {
			if (!inputLimitWarned) {
				inputLimitWarned = true;
				deps.turnState.apply({
					type: "system",
					content: `Paste rejected: composer limit is ${MAX_INPUT_CHARS} characters.`,
					isError: true,
				});
			}
			return;
		}
		const insStart = spliceIntoInput(inserted);
		const chip = decidePasteChip(inserted, insStart, pasteChipCounter + 1);
		if (chip) {
			pasteChipCounter += 1;
			pasteChips = [...pasteChips, chip].sort((a, b) => a.start - b.start);
		} else if (inserted.includes("\n")) {
			pasteChips = [];
		}
	};

	const moveCursor = (dir: "left" | "right"): void => {
		// Fleet focus switcher: empty composer + live fleet cards ->
		// left/right walk worker focus instead of moving an empty cursor.
		const groups = deps.getFleetGroups();
		const fleetActive =
			groups.length > 0 &&
			groups.some((g) => g.workers.some((w) => w.phase === "start" || w.phase === "running"));
		if (deps.input.text === "" && fleetActive) {
			const order = groups.flatMap((g) => g.workers.map((w) => w.index));
			const current = deps.getFleetFocus();
			const pos = current === null ? -1 : order.indexOf(current);
			if (dir === "left") {
				// main -> agent0 -> ... -> last -> main
				deps.setFleetFocus(pos + 1 >= order.length ? null : (order[pos + 1] ?? null));
			} else {
				// right walks back: main <- agent0 <- ... (from main jumps to last)
				deps.setFleetFocus(
					pos <= 0
						? pos === 0
							? null
							: (order[order.length - 1] ?? null)
						: (order[pos - 1] ?? null),
				);
			}
			deps.requestRender();
			return;
		}
		if (dir === "left") {
			deps.input.cursor = Math.max(0, deps.input.cursor - 1);
		} else {
			deps.input.cursor = Math.min(deps.input.text.length, deps.input.cursor + 1);
		}
		escCount = 0;
		selAnchor = null;
	};

	const cursorHome = (): void => {
		deps.input.cursor = 0;
		escCount = 0;
		selAnchor = null;
	};

	const cursorEnd = (): void => {
		deps.input.cursor = deps.input.text.length;
		// End doubles as "jump back to the live bottom" while scrolled.
		deps.setTranscriptScroll(0);
		escCount = 0;
		selAnchor = null;
	};

	const extendSelection = (dir: "left" | "right" | "home" | "end"): void => {
		escCount = 0;
		if (selAnchor === null) selAnchor = deps.input.cursor;
		if (dir === "left") {
			deps.input.cursor = Math.max(0, deps.input.cursor - 1);
		} else if (dir === "right") {
			deps.input.cursor = Math.min(deps.input.text.length, deps.input.cursor + 1);
		} else if (dir === "home") {
			deps.input.cursor = 0;
		} else {
			deps.input.cursor = deps.input.text.length;
		}
	};

	const escPress = (): void => {
		const ts = now();
		escCount = ts - escAt < 500 ? escCount + 1 : 1;
		escAt = ts;
		if (deps.isPttBusy()) {
			deps.pttCancelRecording();
			resetEsc();
		} else if (escCount === 1 && !deps.isBusy() && deps.input.text.length === 0) {
			deps.turnState.dismissLastCommandOutput();
			deps.requestRender();
		} else if (escCount === 2) {
			if (deps.input.text.length > 0) {
				clearDraft();
			}
			if (!deps.isBusy()) {
				resetEsc();
			}
		} else if (escCount >= 3) {
			resetEsc();
			if (deps.isBusy()) {
				deps.abortTurn();
				deps.requestRender();
			}
		}
	};

	const stepHistory = (dir: "prev" | "next"): void => {
		if (dir === "prev" && deps.input.historyIndex > 0) {
			deps.input.historyIndex -= 1;
			deps.input.text = deps.input.history[deps.input.historyIndex] ?? "";
			deps.input.cursor = deps.input.text.length;
			pasteChips = [];
		} else if (dir === "next" && deps.input.historyIndex < deps.input.history.length) {
			deps.input.historyIndex += 1;
			deps.input.text = deps.input.history[deps.input.historyIndex] ?? "";
			deps.input.cursor = deps.input.text.length;
			pasteChips = [];
		}
	};

	return {
		insert,
		paste,
		moveCursor,
		cursorHome,
		cursorEnd,
		extendSelection,
		escPress,
		resetEsc,
		clearDraft,
		stepHistory,
		getSelAnchor: () => selAnchor,
		setSelAnchor: (anchor) => {
			selAnchor = anchor;
		},
		clearSelection: () => {
			selAnchor = null;
		},
		getSelectionSpan: () =>
			selAnchor === null
				? null
				: {
						start: Math.min(selAnchor, deps.input.cursor),
						end: Math.max(selAnchor, deps.input.cursor),
					},
		getPasteChips: () => pasteChips,
		setPasteChips: (chips) => {
			pasteChips = chips;
		},
		clearPasteChips: () => {
			pasteChips = [];
		},
		clearSelectionAndPasteChips: () => {
			selAnchor = null;
			pasteChips = [];
		},
		getInputLimitWarned: () => inputLimitWarned,
		setInputLimitWarned: (warned) => {
			inputLimitWarned = warned;
		},
	};
}
