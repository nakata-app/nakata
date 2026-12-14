// Scroll contract: deterministic proof of smooth
// transcript scrolling. These tests drive the PURE render + scroll-geometry
// layer (renderView's manualScroll window + the onLayout maxScroll probe and
// the anchor helper that entry.ts uses to keep the reading position stable as
// content grows). Mouse/trackpad/PTY behaviour is proven separately by the
// manual/E2E terminal check documented in SCROLL-VERIFICATION.md.
//
// Contract under test:
//   at bottom + new output            → follows
//   scrolled up + new/stream output   → viewport stays anchored
//   return to bottom                  → follow re-enables
//   command band start/end            → no jump
//   terminal resize                   → logical reading position preserved
//   PageUp/PageDown                   → predictable long-session navigation

import { describe, expect, test } from "bun:test";
import type { TranscriptRow } from "../interactive-core/turn-state.ts";
import {
	anchoredScrollAfterGrowth,
	anchoredScrollAfterLayout,
	clampScroll as clampScrollExport,
	pageStep as pageStepExport,
	type TranscriptScrollLayout,
} from "./scroll-anchor.ts";
import { getTheme } from "./shared/theme.ts";
import { renderView, type ViewState } from "./view.ts";

const theme = getTheme("graphite");
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

function msg(id: string, content: string): TranscriptRow {
	return { id, kind: "assistant", content, revision: 0, status: "complete", collapsed: true };
}

function frame(rows: TranscriptRow[], transcriptScroll: number, height = 10, width = 40): string[] {
	let maxScroll = 0;
	const state = {
		rows,
		hiddenRows: 0,
		input: "",
		cursor: 0,
		busy: false,
		modelName: "m",
		cwd: "/tmp",
		transcriptScroll,
	} as unknown as ViewState;
	const lines = renderView(state, {
		width,
		height,
		theme,
		onLayout: ({ maxScroll: m }) => {
			maxScroll = m;
		},
	});
	(lines as unknown as { maxScroll: number }).maxScroll = maxScroll;
	return lines;
}

function maxScrollOf(rows: TranscriptRow[], height = 10, width = 40): number {
	const lines = frame(rows, 0, height, width);
	return (lines as unknown as { maxScroll: number }).maxScroll;
}

describe("follow / anchor / return-to-bottom", () => {
	const long = () => Array.from({ length: 30 }, (_, i) => msg(`m${i}`, `message ${i}`));

	test("at bottom + new output → follows (newest line stays visible)", () => {
		const rows = long();
		const before = strip(frame(rows, 0).join("\n"));
		expect(before).toContain("message 29");
		// New output appended at the bottom while following.
		const grown = [...rows, msg("m30", "message 30")];
		const after = strip(frame(grown, 0).join("\n"));
		expect(after).toContain("message 30"); // followed the new bottom
		expect(after).not.toContain("message 0");
	});

	test("scrolled up + new output → viewport stays anchored on the same line", () => {
		// A tall transcript in a short viewport so the content genuinely overflows.
		const rows = Array.from({ length: 80 }, (_, i) => msg(`m${i}`, `message ${i}`));
		const H = 8;
		const mx = maxScrollOf(rows, H);
		expect(mx).toBeGreaterThan(10); // sanity: content really overflows
		// Scroll up into the middle of the history.
		const offset = Math.floor(mx / 2);
		// Full rendered height (what onLayout measures) before and after growth.
		const oldH = maxScrollOf(rows, H) + (H - 1);
		const view1 = strip(frame(rows, offset, H).join("\n"));
		// The set of history lines currently visible in the scrolled-up viewport.
		const visibleBefore = view1
			.split("\n")
			.map((l) => l.trim())
			.filter((l) => /^message \d+$/.test(l));
		expect(visibleBefore.length).toBeGreaterThan(0);
		const anchorLine = visibleBefore[Math.floor(visibleBefore.length / 2)]!;
		// New output arrives at the bottom; recompute the anchored offset.
		const grown = [...rows, msg("m80", "message 80"), msg("m81", "message 81")];
		const newH = maxScrollOf(grown, H) + (H - 1);
		const anchored = clampScrollExport(
			anchoredScrollAfterGrowth(offset, oldH, newH),
			maxScrollOf(grown, H),
		);
		const view2 = strip(frame(grown, anchored, H).join("\n"));
		// The same anchor line is still on screen — no jump to the new bottom.
		expect(view2).toContain(anchorLine);
		expect(view2).not.toContain("message 81");
	});

	test("following offset stays 0 across growth (isFollowing/anchor)", () => {
		expect(anchoredScrollAfterGrowth(0, 20, 25)).toBe(0);
		expect(anchoredScrollAfterGrowth(5, 20, 25)).toBe(10); // grew by 5, anchored
	});

	test("growth is anchored in the first frame without a corrective redraw", () => {
		const rows = Array.from({ length: 80 }, (_, i) => msg(`m${i}`, `message ${i}`));
		let previousMax = maxScrollOf(rows, 12);
		let offset = Math.floor(previousMax / 2);
		const draw = (currentRows: TranscriptRow[]) => renderView({
			rows: currentRows, hiddenRows: 0, input: "", cursor: 0, busy: false,
			modelName: "m", cwd: "/tmp", transcriptScroll: offset,
		} as unknown as ViewState, {
			width: 40, height: 12, theme,
			onLayout: ({ maxScroll }) => {
				offset = clampScrollExport(anchoredScrollAfterGrowth(offset, previousMax, maxScroll), maxScroll);
				previousMax = maxScroll;
				return offset;
			},
		});
		const before = draw(rows);
		const grown = [...rows, ...Array.from({ length: 10 }, (_, i) => msg(`new${i}`, `new output ${i}`))];
		const firstFrame = draw(grown);
		expect(firstFrame).toEqual(before);
		expect(draw(grown)).toEqual(firstFrame);
	});

	test.each([-5, 0, 1000])("layout correction %i clamps before selecting the current window", (correction) => {
		const rows = long();
		const max = maxScrollOf(rows, 12);
		let calls = 0;
		const actual = renderView({
			rows, hiddenRows: 0, input: "", cursor: 0, busy: false,
			modelName: "m", cwd: "/tmp", transcriptScroll: 10,
		} as unknown as ViewState, {
			width: 40, height: 12, theme,
			onLayout: () => { calls++; return correction; },
		});
		expect(actual.join("\n")).toBe(frame(rows, clampScrollExport(correction, max), 12).join("\n"));
		expect(calls).toBe(1);
	});

	test("return to bottom → follow re-enables (offset 0 shows newest)", () => {
		const rows = [...long(), msg("m30", "message 30")];
		const back = strip(frame(rows, 0).join("\n"));
		expect(back).toContain("message 30");
	});
});

describe("no-jump on height changes (expand/collapse, band, resize)", () => {
	const long = () => Array.from({ length: 30 }, (_, i) => msg(`m${i}`, `message ${i}`));

	test("report expand → anchored offset absorbs the added lines", () => {
		// Expanding a block adds N lines ABOVE the bottom; a scrolled-up reader
		// keeps their line by growing the offset by exactly N.
		expect(anchoredScrollAfterGrowth(8, 40, 46)).toBe(14); // +6 lines expanded
		// Collapsing removes lines; offset shrinks by the same amount, never < 0.
		expect(anchoredScrollAfterGrowth(14, 46, 40)).toBe(8);
		expect(anchoredScrollAfterGrowth(2, 46, 40)).toBe(0); // big collapse → floor
	});

	test("command band start/end → no jump for a scrolled-up reader", () => {
		// The live command band is one extra row that appears/disappears below the
		// transcript. For a follower it must not matter; for a scrolled-up reader
		// the anchored offset compensates by ±1.
		expect(anchoredScrollAfterGrowth(0, 20, 21)).toBe(0); // follower unaffected
		expect(anchoredScrollAfterGrowth(7, 20, 21)).toBe(8); // band opened: +1
		expect(anchoredScrollAfterGrowth(8, 21, 20)).toBe(7); // band closed: -1
	});

	test("terminal resize → logical reading position preserved (not forced to bottom)", () => {
		const rows = long();
		// A scrolled-up reader whose viewport shows a known anchor line.
		const wideMax = maxScrollOf(rows, 10, 60);
		const offset = wideMax - 3;
		const wide = strip(frame(rows, offset, 10, 60).join("\n"));
		const anchor = wide.split("\n").find((l) => /message \d+/.test(l))!.trim();
		// Resize narrower: wrapping changes the display height, so the offset must
		// be re-derived from the anchor, NOT reset to 0. We assert the anchor stays
		// reachable at the re-anchored offset (proving resize does not force bottom).
		const oldH = frame(rows, 0, 10, 60).length;
		const newH = frame(rows, 0, 10, 30).length;
		const reanchored = clampScrollExport(anchoredScrollAfterGrowth(offset, oldH, newH), maxScrollOf(rows, 10, 30));
		const narrow = strip(frame(rows, reanchored, 10, 30).join("\n"));
		expect(narrow).toContain(anchor.split(/\s+/).slice(0, 2).join(" "));
	});
});

test("reading a long message survives width reflow in the first frame", () => {
	const rows = Array.from({ length: 50 }, (_, i) => msg(`m${i}`, `message ${i} ${"word ".repeat(14)}`));
	let offset = 0;
	let previousMax = 0;
	let previousLayout: TranscriptScrollLayout | undefined;
	const draw = (width: number) => renderView({
		rows, hiddenRows: 0, input: "", cursor: 0, busy: false,
		modelName: "m", cwd: "/tmp", transcriptScroll: offset,
	} as unknown as ViewState, {
		width, height: 14, theme,
		onLayout: (layout) => {
			offset = anchoredScrollAfterLayout(offset, previousLayout, layout);
			previousMax = layout.maxScroll;
			previousLayout = layout;
			return offset;
		},
	}).map(strip);
	draw(90);
	offset = Math.floor(previousMax / 2);
	const before = draw(90);
	const anchor = before.find((line) => /^message \d+/.test(line))!.match(/^message \d+/)![0];
	expect(draw(40).find((line) => /^message \d+/.test(line))).toStartWith(anchor);
});

describe("PageUp/PageDown predictable navigation", () => {
	test("page step is one viewport minus one row of overlap", () => {
		expect(pageStepExport(10)).toBe(9);
		expect(pageStepExport(1)).toBe(1);
		expect(pageStepExport(40)).toBe(39);
	});

	test("clamp keeps offset within [0, maxScroll]", () => {
		expect(clampScrollExport(-5, 100)).toBe(0);
		expect(clampScrollExport(250, 100)).toBe(100);
		expect(clampScrollExport(40, 100)).toBe(40);
	});
});

describe("logical reading anchors through real transcript changes", () => {
	function reader() {
		let rows = Array.from({ length: 60 }, (_, i) => msg(`m${i}`, `message ${i}`));
		let offset = 0;
		let previous: TranscriptScrollLayout | undefined;
		const draw = (width = 50, height = 14) => renderView({
			rows, hiddenRows: 0, input: "", cursor: 0, busy: false,
			modelName: "m", cwd: "/tmp", transcriptScroll: offset,
		} as unknown as ViewState, {
			width, height, theme,
			onLayout: (layout) => {
				offset = anchoredScrollAfterLayout(offset, previous, layout);
				previous = layout;
				return offset;
			},
		}).map(strip);
		draw();
		offset = Math.floor(previous!.maxScroll / 2);
		return {
			draw,
			setRows: (next: TranscriptRow[]) => { rows = next; },
			get rows() { return rows; },
			get offset() { return offset; },
			get maxScroll() { return previous!.maxScroll; },
			scroll: (delta: number) => { offset = clampScrollExport(offset + delta, previous!.maxScroll); },
			bottom: () => { offset = 0; },
		};
	}
	const firstMessage = (lines: string[]) => lines.find((line) => /^message \d+/.test(line))!;

	test("append below preserves the frame, wheel navigation still moves both directions", () => {
		const r = reader();
		const before = r.draw();
		r.setRows([...r.rows, msg("new", "new output ".repeat(20))]);
		expect(r.draw()).toEqual(before);
		r.scroll(3);
		expect(firstMessage(r.draw())).not.toBe(firstMessage(before));
		r.scroll(-3);
		expect(r.draw()).toEqual(before);
		r.bottom();
		expect(r.draw().join("\n")).toContain("new output");
		r.setRows([...r.rows, msg("newer", "latest message")]);
		expect(r.draw().join("\n")).toContain("latest message");
		expect(r.offset).toBe(0);
	});

	test("changing hidden reasoning above preserves the frame and scroll height", () => {
		const r = reader();
		const thinking: TranscriptRow = { id: "thought", kind: "thinking", content: "detail\n".repeat(30), status: "complete", revision: 0, collapsed: true };
		r.setRows([thinking, ...r.rows]);
		const before = r.draw();
		const collapsedMax = r.maxScroll;
		r.setRows([{ ...thinking, collapsed: false, revision: 1 }, ...r.rows.slice(1)]);
		expect(r.draw()).toEqual(before);
		expect(r.maxScroll).toBe(collapsedMax);
		r.setRows([{ ...thinking, revision: 2 }, ...r.rows.slice(1)]);
		expect(r.draw()).toEqual(before);
	});

	test("removing older rows keeps the message; removing the anchor selects its successor", () => {
		const r = reader();
		const anchor = firstMessage(r.draw());
		r.setRows(r.rows.slice(5));
		expect(firstMessage(r.draw())).toBe(anchor);
		const number = Number(anchor.match(/^message (\d+)/)![1]);
		r.setRows(r.rows.filter((row) => row.id !== `m${number}`));
		expect(firstMessage(r.draw())).toBe(`message ${number + 1}`);
		r.setRows([]);
		r.draw();
		expect(r.offset).toBe(0);
	});

	test("changing viewport height preserves the first visible message", () => {
		const r = reader();
		const anchor = firstMessage(r.draw());
		expect(firstMessage(r.draw(50, 18))).toBe(anchor);
	});
});
