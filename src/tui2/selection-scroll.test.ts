import { describe, expect, test } from "bun:test";
import { contentRowAt, contentSpanToScreen } from "./mouse-selection.ts";
import { selectionScrollOffset, shiftContentRow, type TranscriptScrollLayout } from "./scroll-anchor.ts";
import { getTheme } from "./shared/theme.ts";
import { renderView } from "./view.ts";

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const HEIGHT = 12;

/** Render like entry.ts: report layout, return the plain frame + the layout. */
function frameAt(rowCount: number, scroll: number, retired: number) {
	const rows = Array.from({ length: rowCount }, (_, i) => ({
		id: `m-${i + retired}`,
		kind: "assistant" as const,
		content: `message ${i + retired}`,
		status: "complete" as const,
	}));
	let layout!: TranscriptScrollLayout;
	const lines = renderView(
		{ rows, hiddenRows: 0, input: "", cursor: 0, busy: false, modelName: "m", cwd: "/tmp", transcriptScroll: scroll } as never,
		{ width: 60, height: HEIGHT, theme: getTheme("aurora"), onLayout: (l: TranscriptScrollLayout) => { layout = l; return scroll; } } as never,
	).map(strip);
	return { lines, layout };
}

describe("selection survives layout changes above it", () => {
	test("first scroll-up reveals retired rows: the highlight stays on the same text", () => {
		// 30 rows live at the bottom; 20 older rows were retired (hidden) until the lift.
		const bottom = frameAt(30, 0, 20);
		const pressRow = bottom.lines.findIndex((l) => l.includes("message 47")) + 1;
		expect(pressRow).toBeGreaterThan(0);
		const content = contentRowAt(pressRow, bottom.layout.maxScroll - 0);

		// Scroll up one line: the bounded window lifts, 20 older rows appear above.
		const lifted = frameAt(50, 1, 0);
		const naive = contentSpanToScreen({ from: content, to: content }, lifted.layout.maxScroll - 1, 1, lifted.lines.length);
		const naiveText = naive ? lifted.lines[naive.from - 1] : "";
		expect(naiveText).not.toContain("message 47"); // the bug: slid onto other text

		const fixed = shiftContentRow(content, bottom.layout, lifted.layout);
		const span = contentSpanToScreen({ from: fixed, to: fixed }, selectionScrollOffset(lifted.layout.maxScroll, 1, lifted.layout.scrolledBannerRows), 1, lifted.lines.length);
		expect(span).not.toBeNull();
		expect(lifted.lines[span!.from - 1]).toContain("message 47");
	});

	test("long scroll up and back keeps the same text selected", () => {
		let prev = frameAt(50, 0, 0);
		const pressRow = prev.lines.findIndex((l) => l.includes("message 48")) + 1;
		let content = contentRowAt(pressRow, prev.layout.maxScroll);
		let onScreen = 0;
		for (const scroll of [1, 9, 25, 38, 25, 9, 2, 0]) {
			const next = frameAt(50, scroll, 0);
			content = shiftContentRow(content, prev.layout, next.layout);
			const span = contentSpanToScreen({ from: content, to: content }, selectionScrollOffset(next.layout.maxScroll, scroll, next.layout.scrolledBannerRows), 1, next.lines.length);
			const visible = next.lines.findIndex((l) => l.includes("message 48")) + 1;
			// While the message is on screen the highlight must sit exactly on it.
			if (visible > 0) {
				onScreen++;
				expect(span?.from).toBe(visible);
			}
			prev = next;
		}
		expect(onScreen).toBeGreaterThan(0);
	});

	test("a row that no longer exists leaves the anchor untouched", () => {
		const layout = (rows: { id: string; start: number; height: number }[]): TranscriptScrollLayout => ({ maxScroll: 10, contentBias: 2, rows });
		const before = layout([{ id: "a", start: 0, height: 3 }, { id: "b", start: 3, height: 3 }]);
		const after = layout([{ id: "b", start: 0, height: 3 }]);
		expect(shiftContentRow(2 + 1, before, after)).toBe(3); // row "a" trimmed away
		expect(shiftContentRow(2 + 4, before, after)).toBe(2 + 1); // "b" moved up by 3 lines
	});
});
