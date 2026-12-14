import { getGraphemeSegmenter } from "../utils/intl.ts";

/** Inclusive, 1-based terminal screen coordinates. */
export interface SelectionSpan {
	from: number;
	to: number;
	fromCol?: number;
	toCol?: number;
}

/**
 * A span in CONTENT coordinates: the same shape, but the rows are transcript
 * rows (1-based) instead of screen rows.
 *
 * Screen rows are not a stable reference for a selection. Scrolling moves the
 * text underneath a fixed row, so a span stored as screen rows slides onto
 * whatever line happens to sit at that row after the wheel moves — the reported
 * bug ("selection never stays put while scrolling"), which also made the
 * release-time copy silently drop, because the frame no longer matched the one
 * captured when the drag started.
 *
 * Content row = screen row + scroll offset (see contentRowAt), so the anchor
 * keeps pointing at the same TEXT while the view scrolls. That is the behavior
 * a terminal emulator gives for free: the highlight stays on the words.
 */
export type ContentSpan = SelectionSpan;

/**
 * Content row for a screen row, at a scroll offset of
 * `maxScroll - transcriptScroll` (both reported by the transcript layout probe).
 */
export function contentRowAt(screenRow: number, scrollOffsetRows: number): number {
	return screenRow + scrollOffsetRows;
}

/**
 * Project a content-anchored span onto the screen rows it occupies at the
 * CURRENT scroll offset, clamped to the rows the committed frame actually has.
 * Returns null when none of the selection is on screen.
 *
 * A clamped end loses its column: the row it was clamped to is a middle row of
 * the selection, so it starts at column 1 / runs to the end of the line
 * (`copySelection` treats a missing column that way).
 */
export function contentSpanToScreen(
	span: ContentSpan,
	scrollOffsetRows: number,
	firstRow = 1,
	lastRow = Number.POSITIVE_INFINITY,
): SelectionSpan | null {
	const rawFrom = span.from - scrollOffsetRows;
	const rawTo = span.to - scrollOffsetRows;
	const from = Math.max(firstRow, rawFrom);
	const to = Math.min(lastRow, rawTo);
	if (to < from) return null;
	return {
		from,
		to,
		...(from === rawFrom && span.fromCol !== undefined ? { fromCol: span.fromCol } : {}),
		...(to === rawTo && span.toCol !== undefined ? { toCol: span.toCol } : {}),
	};
}

/**
 * Clip a screen span to the rows `[first, last]`. An end that is cut off loses
 * its column, so the clipped edge row is selected to its line boundary (the
 * same convention as `contentSpanToScreen`). Null when nothing is left.
 */
export function clampSelectionRows(span: SelectionSpan, first: number, last: number): SelectionSpan | null {
	const from = Math.max(first, span.from);
	const to = Math.min(last, span.to);
	if (to < from) return null;
	return {
		from,
		to,
		...(from === span.from && span.fromCol !== undefined ? { fromCol: span.fromCol } : {}),
		...(to === span.to && span.toCol !== undefined ? { toCol: span.toCol } : {}),
	};
}

export function selectionSpan(
	start: { row: number; col: number },
	end: { row: number; col: number },
): SelectionSpan {
	const forward = start.row < end.row || (start.row === end.row && start.col <= end.col);
	const [first, last] = forward ? [start, end] : [end, start];
	return { from: first.row, to: last.row, fromCol: first.col, toCol: last.col };
}

function selectedRange(text: string, row: number, span: SelectionSpan): [number, number] {
	if (row < span.from || row > span.to) return [0, 0];
	const from = row === span.from ? (span.fromCol ?? 1) : 1;
	const to = row === span.to ? (span.toCol ?? Infinity) : Infinity;
	let column = 1;
	let start = text.length;
	let end = text.length;
	for (const { segment, index } of getGraphemeSegmenter().segment(text)) {
		const width = Bun.stringWidth(segment);
		if (column > to) break;
		// Intersecting either cell of a wide glyph selects the whole grapheme.
		if (column + width > from) {
			start = Math.min(start, index);
			end = index + segment.length;
		}
		column += width;
	}
	return [start, end];
}

export function copySelection(lines: readonly string[], span: SelectionSpan): string {
	const selected: string[] = [];
	for (let row = Math.max(1, span.from); row <= Math.min(lines.length, span.to); row++) {
		const line = lines[row - 1] ?? "";
		const [start, end] = selectedRange(line, row, span);
		selected.push(line.slice(start, end));
	}
	// Copy exactly the selected text: indentation, empty lines and visible chrome
	// cannot be distinguished reliably by regex and must not be silently erased.
	return selected.join("\n");
}

export function highlightSelection(line: string, row: number, span: SelectionSpan): string {
	if (row < span.from || row > span.to) return line;
	const sgr = /\x1b\[[0-9;:]*m/g;
	const plain = line.replace(sgr, "");
	const [start, end] = selectedRange(plain, row, span);
	if (start === end) return line;
	let offset = 0;
	let selected = false;
	let originalReverse = false;
	let output = "";
	for (const token of line.split(/(\x1b\[[0-9;:]*m)/)) {
		if (token.startsWith("\x1b[")) {
			const codes = token.slice(2, -1).split(";");
			for (let i = 0; i < codes.length; i++) {
				const code = codes[i];
				if (code === "38" || code === "48" || code === "58") {
					i += codes[i + 1] === "5" ? 2 : codes[i + 1] === "2" ? 4 : 0;
					continue;
				}
				if (code === "7") originalReverse = true;
				else if (code === "" || code === "0" || code === "27") originalReverse = false;
			}
			output += token;
			if (selected) output += "\x1b[7m";
			continue;
		}
		for (const char of token) {
			const inside = offset >= start && offset < end;
			if (inside !== selected) {
				output += inside || originalReverse ? "\x1b[7m" : "\x1b[27m";
				selected = inside;
			}
			output += char;
			offset += char.length;
		}
	}
	if (selected && !originalReverse) output += "\x1b[27m";
	return output;
}
