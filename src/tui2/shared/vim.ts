// Vim word-motion cursor math for the single-line input. Pure functions (no React,
// no state) so they unit-test directly. "word" (w/b/e) splits on transitions between
// word graphemes, punctuation, and whitespace; "WORD" (W/B/E) splits only on
// whitespace. All returned cursor positions are grapheme boundaries.

import { getGraphemeSegmenter, nextGraphemeBoundary, prevGraphemeBoundary } from "../../utils/intl.ts";

type Cls = 0 | 1 | 2; // 0 whitespace · 1 word · 2 punctuation (WORD mode collapses 1|2)
type G = { segment: string; index: number; end: number };

function cls(ch: string, big: boolean): Cls {
	if (/^\s+$/u.test(ch)) return 0;
	if (big) return 1;
	return /^[\p{L}\p{N}_]/u.test(ch) ? 1 : 2;
}

function graphemes(v: string): G[] {
	const raw = Array.from(getGraphemeSegmenter().segment(v));
	return raw.map((part, i) => ({
		segment: part.segment,
		index: part.index,
		end: raw[i + 1]?.index ?? v.length,
	}));
}

function atOrAfter(gs: G[], c: number): number {
	const exact = gs.findIndex((g) => g.index >= c);
	if (exact >= 0) return exact;
	return gs.length;
}

function containingOrAfter(gs: G[], c: number): number {
	const found = gs.findIndex((g) => c <= g.index || (c > g.index && c < g.end));
	return found >= 0 ? found : gs.length;
}

/** "w"/"W": start of the next word at or after the cursor (may return v.length). */
export function wordForward(v: string, c: number, big: boolean): number {
	const n = v.length;
	if (c >= n) return n;
	const gs = graphemes(v);
	let i = containingOrAfter(gs, Math.max(0, c));
	if (i >= gs.length) return n;
	const start = cls(gs[i]!.segment, big);
	if (start !== 0) {
		while (i < gs.length && cls(gs[i]!.segment, big) === start) i++;
	}
	while (i < gs.length && cls(gs[i]!.segment, big) === 0) i++;
	return i < gs.length ? gs[i]!.index : n;
}

/** "b"/"B": start of the previous word before the cursor. */
export function wordBack(v: string, c: number, big: boolean): number {
	const gs = graphemes(v);
	if (gs.length === 0 || c <= 0) return 0;
	const boundary = prevGraphemeBoundary(v, Math.min(v.length, c));
	let i = gs.findIndex((g) => g.index === boundary);
	if (i < 0) i = Math.max(0, atOrAfter(gs, boundary) - 1);
	while (i > 0 && cls(gs[i]!.segment, big) === 0) i--;
	if (i === 0 && cls(gs[i]!.segment, big) === 0) return 0;
	const k = cls(gs[i]!.segment, big);
	while (i - 1 >= 0 && cls(gs[i - 1]!.segment, big) === k) i--;
	return gs[i]?.index ?? 0;
}

/** "e"/"E": start index of the final grapheme in the current/next word. */
export function wordEnd(v: string, c: number, big: boolean): number {
	const gs = graphemes(v);
	if (gs.length === 0) return 0;
	let i = containingOrAfter(gs, Math.min(v.length, Math.max(0, c)));
	if (i < gs.length && gs[i]!.index === c) i++;
	while (i < gs.length && cls(gs[i]!.segment, big) === 0) i++;
	if (i >= gs.length) return gs[gs.length - 1]!.index;
	const k = cls(gs[i]!.segment, big);
	while (i + 1 < gs.length && cls(gs[i + 1]!.segment, big) === k) i++;
	return gs[i]!.index;
}

/**
 * The [from, to) slice an operator (d/c) should remove for a motion key, or null
 * if the key is not a supported motion. Forward motions delete cursor→target;
 * backward motions delete target→cursor; "e" is inclusive of the end grapheme.
 */
export function motionRange(
	v: string,
	c: number,
	key: string,
): { from: number; to: number } | null {
	const cursor = Math.min(v.length, Math.max(0, c));
	switch (key) {
		case "w":
			return { from: cursor, to: wordForward(v, cursor, false) };
		case "W":
			return { from: cursor, to: wordForward(v, cursor, true) };
		case "e": {
			const end = wordEnd(v, cursor, false);
			return { from: cursor, to: nextGraphemeBoundary(v, end) };
		}
		case "E": {
			const end = wordEnd(v, cursor, true);
			return { from: cursor, to: nextGraphemeBoundary(v, end) };
		}
		case "b":
			return { from: wordBack(v, cursor, false), to: cursor };
		case "B":
			return { from: wordBack(v, cursor, true), to: cursor };
		case "$":
			return { from: cursor, to: v.length };
		case "0":
			return { from: 0, to: cursor };
		default:
			return null;
	}
}

// ── Composer edit semantics (extracted from tui2/entry.ts applyAction) ──────
// Pure state machine for the composer's vim normal-mode + undo/redo + kill
// ring. The TUI keeps ownership of the mutable input object; these helpers
// return the NEW input fields (or null = "no change") so the switch cases in
// entry.ts stay thin and the math is unit-testable in isolation.

export interface ComposerEditState {
	vimMode: "normal" | "insert";
	vimOperator: string | null;
	undoStack: Array<{ value: string; cursor: number }>;
	redoStack: Array<{ value: string; cursor: number }>;
	killRing: string | null;
}
/**
 * Apply a vim motion in normal mode. Mutates nothing: returns the new
 * { text, cursor, mode } — or null when the motion is a no-op.
 */
export function vimMotion(
	state: ComposerEditState,
	text: string,
	cursor: number,
	key: string,
): { text: string; cursor: number; state: ComposerEditState } | null {
	const safeCursor = cursor >= text.length
		? text.length
		: prevGraphemeBoundary(text, Math.max(0, cursor) + 1);
	let next = safeCursor;
	if (key === "h" || key === "j") next = prevGraphemeBoundary(text, safeCursor);
	else if (key === "l" || key === "k") next = nextGraphemeBoundary(text, safeCursor);
	else if (key === "0") next = 0;
	else if (key === "$") next = text.length;
	else if (key === "w") next = wordForward(text, safeCursor, false);
	else if (key === "W") next = wordForward(text, safeCursor, true);
	else if (key === "b") next = wordBack(text, safeCursor, false);
	else if (key === "B") next = wordBack(text, safeCursor, true);
	else if (key === "e") next = wordEnd(text, safeCursor, false);
	else if (key === "E") next = wordEnd(text, safeCursor, true);
	else return null;

	if (state.vimOperator) {
		const range = motionRange(text, safeCursor, key);
		if (range) {
			const undoStack = pushUndo(state.undoStack, text, safeCursor);
			return {
				text: text.slice(0, range.from) + text.slice(range.to),
				cursor: range.from,
				state: { ...state, vimOperator: null, undoStack, redoStack: [] },
			};
		}
		return {
			text,
			cursor: next,
			state: { ...state, vimOperator: null },
		};
	}
	return { text, cursor: next, state };
}

/** Cap-bounded undo push; clears the redo stack (standard editor semantics). */
export function pushUndo(
	stack: Array<{ value: string; cursor: number }>,
	value: string,
	cursor: number,
	cap = 200,
): Array<{ value: string; cursor: number }> {
	const next = stack.length >= cap ? stack.slice(1) : stack.slice();
	next.push({ value, cursor });
	return next;
}

/** Vim `u`: pops undo, pushes redo. Returns new input fields or null. */
export function vimUndo(
	state: ComposerEditState,
	text: string,
	cursor: number,
): { text: string; cursor: number; state: ComposerEditState } | null {
	const undoStack = [...state.undoStack];
	const prev = undoStack.pop();
	if (!prev) return null;
	return {
		text: prev.value,
		cursor: prev.cursor,
		state: {
			...state,
			undoStack,
			redoStack: [...state.redoStack, { value: text, cursor }],
		},
	};
}

/** Ctrl+_ redo; returns new input fields or null. */
export function vimRedo(
	state: ComposerEditState,
	text: string,
	cursor: number,
): { text: string; cursor: number; state: ComposerEditState } | null {
	const redoStack = [...state.redoStack];
	const next = redoStack.pop();
	if (!next) return null;
	return {
		text: next.value,
		cursor: next.cursor,
		state: {
			...state,
			undoStack: [...state.undoStack, { value: text, cursor }],
			redoStack,
		},
	};
}

/** Ctrl+W: delete the word before the cursor into the kill ring. */
export function killWordBefore(
	text: string,
	cursor: number,
): { text: string; cursor: number; killed: string } {
	const safeCursor = cursor >= text.length
		? text.length
		: prevGraphemeBoundary(text, Math.max(0, cursor) + 1);
	const start = text
		.slice(0, safeCursor)
		.replace(/\s+$/u, "")
		.replace(/\S+$/u, "").length;
	return { text: text.slice(0, start) + text.slice(safeCursor), cursor: start, killed: text.slice(start, safeCursor) };
}

/** Ctrl+U: kill to start of line. */
export function killToStart(
	text: string,
	cursor: number,
): { text: string; cursor: number; killed: string } {
	const safeCursor = cursor >= text.length ? text.length : prevGraphemeBoundary(text, Math.max(0, cursor) + 1);
	return { text: text.slice(safeCursor), cursor: 0, killed: text.slice(0, safeCursor) };
}

/** Ctrl+K: kill to end of line. */
export function killToEnd(
	text: string,
	cursor: number,
): { text: string; cursor: number; killed: string } {
	const safeCursor = cursor >= text.length ? text.length : prevGraphemeBoundary(text, Math.max(0, cursor) + 1);
	return { text: text.slice(0, safeCursor), cursor: safeCursor, killed: text.slice(safeCursor) };
}

/** Ctrl+Y: yank the kill ring back in at the cursor. */
export function yank(
	text: string,
	cursor: number,
	killRing: string | null,
): { text: string; cursor: number } | null {
	if (!killRing) return null;
	const safeCursor = cursor >= text.length ? text.length : prevGraphemeBoundary(text, Math.max(0, cursor) + 1);
	return {
		text: text.slice(0, safeCursor) + killRing + text.slice(safeCursor),
		cursor: safeCursor + killRing.length,
	};
}
