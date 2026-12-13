import { describe, expect, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { ansiVisibleWidth } from "./markdown.ts";
import { RESET } from "./shared/paint.ts";
import { getTheme } from "./shared/theme.ts";
import {
	centerPickerWindow,
	diffViewerMaxScroll,
	formatPermissionDetail,
	headAndTailWindow,
	paintFullWidthBgLine,
	renderBand,
	renderDiffViewer,
} from "./view-panel-overlays.ts";

describe("view-panel-overlays helpers", () => {
	test("centerPickerWindow centers selection inside available slice and handles empty list", () => {
		expect(centerPickerWindow(0, 3, 5)).toEqual({ start: 0, end: 0, sel: 0 });
		expect(centerPickerWindow(10, 5, 4)).toEqual({ start: 3, end: 7, sel: 5 });
		expect(centerPickerWindow(10, 99, 4)).toEqual({ start: 6, end: 10, sel: 9 });
	});

	test("headAndTailWindow preserves head/tail or single ellipsis line when constrained", () => {
		const lines = ["1", "2", "3", "4", "5"];
		expect(headAndTailWindow(lines, 5)).toEqual(lines);
		const clipped = headAndTailWindow(lines, 3).map(stripVTControlCharacters);
		expect(clipped).toHaveLength(3);
		expect(clipped[0]).toBe("1");
		expect(clipped[1]).toContain("3 lines omitted");
		expect(clipped[2]).toBe("5");
		expect(stripVTControlCharacters(headAndTailWindow(lines, 1)[0]!)).toContain("5 lines omitted");
	});

	test("formatPermissionDetail truncates oversized payloads and handles circular input safely", () => {
		const circular: Record<string, unknown> = {};
		circular.self = circular;
		expect(formatPermissionDetail(circular)).toContain("Unable to serialize input");

		const large = { data: "x".repeat(200) };
		const clipped = formatPermissionDetail(large, 40);
		expect(clipped).toContain("characters omitted");
		expect(clipped.endsWith(`${"x".repeat(14)}"}`)).toBe(true);
	});

	test("paintFullWidthBgLine reopens background after inner RESET and pads exact width", () => {
		const bg = "\x1b[48;2;10;20;30m";
		const out = paintFullWidthBgLine(`hi${RESET}there`, 12, bg);
		expect(out.startsWith(bg)).toBe(true);
		expect(out).toContain(`${RESET}${bg}there`);
		expect(out.endsWith(RESET)).toBe(true);
		expect(ansiVisibleWidth(out)).toBe(12);
	});

	test("renderBand preserves bordered padding width", () => {
		const theme = getTheme("aurora");
		const band = renderBand("Title", 20, theme.question);
		expect(ansiVisibleWidth(band)).toBe(20);
	});

	test("renderDiffViewer renders unified vs split mode and matches diffViewerMaxScroll", () => {
		const theme = getTheme("aurora");
		const diff = [
			"@@ -1,2 +1,2 @@",
			"-old line",
			"+new line",
			" context",
		].join("\n");
		const narrow = renderDiffViewer({ diff, scroll: 0, lastG: false }, 80, 10, theme).map(stripVTControlCharacters);
		expect(narrow[0]).toContain("4 lines");
		expect(narrow.join("\n")).toContain("-old line");

		const split = renderDiffViewer({ diff, scroll: 0, lastG: false }, 130, 10, theme).map(stripVTControlCharacters);
		expect(split[0]).toContain("split");
		expect(split.join("\n")).toContain("old line");
		expect(split.join("\n")).toContain("new line");
		expect(diffViewerMaxScroll(diff, 10, 130)).toBe(0);
	});
});
