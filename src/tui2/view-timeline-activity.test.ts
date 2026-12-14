import { describe, expect, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import type { TranscriptRow } from "../interactive-core/turn-state.ts";
import { ansiVisibleWidth } from "./markdown.ts";
import { getTheme } from "./shared/theme.ts";
import { renderFleetGroup } from "./view-timeline.ts";
import {
	groupExplorationRows,
	isBinarySample,
	renderActivity,
	sanitizeTextLine,
	trimBlankRuns,
} from "./view-timeline-activity.ts";

describe("view-timeline-activity helpers", () => {
	test("sanitizeTextLine strips C0/C1 control sequences and expands tabs", () => {
		expect(sanitizeTextLine("a\tb\x08c\u009bd")).toBe("a  bc\ufffdd");
	});

	test("isBinarySample rejects binary byte runs while passing normal UTF-8 prose", () => {
		expect(isBinarySample(["hello world", "türkçe karakter ğüşıöç"])).toBe(false);
		expect(isBinarySample(["\x01\x02\x03\x04\x05abc"])).toBe(true);
	});

	test("trimBlankRuns collapses 3+ consecutive newlines and outer blanks", () => {
		expect(trimBlankRuns("\n\nhello\n\n\n\nworld\n\n")).toBe("hello\n\nworld");
	});

	test("groupExplorationRows collapses adjacent Reads into a Read group and preserves AskUserQuestion", () => {
		const rows: TranscriptRow[] = [
			{ id: "1", kind: "tool", name: "Read", preview: "a.ts", content: "1\n2", status: "complete", revision: 0 },
			{ id: "2", kind: "tool", name: "Read", preview: "b.ts", content: "3", status: "complete", revision: 0 },
			{ id: "3", kind: "tool", name: "AskUserQuestion", preview: "Pick one?", content: "", status: "live", revision: 0 },
		];
		const grouped = groupExplorationRows(rows);
		expect(grouped).toHaveLength(2);
		expect(grouped[0]?.name).toBe("Read");
		expect(grouped[0]?.group).toHaveLength(2);
		expect(grouped[1]?.name).toBe("AskUserQuestion");
	});

	test("renderActivity formats sub-minute elapsed and stalled tier guidance", () => {
		const theme = getTheme("aurora");
		const fast = renderActivity({ busy: true, busyElapsedMs: 2500 }, 80, theme).map(stripVTControlCharacters).join("\n");
		expect(fast).toContain("Working · 2.5s");
		const stalled = renderActivity({ busy: true, busyElapsedMs: 185_000 }, 90, theme)
			.map(stripVTControlCharacters)
			.join("\n");
		expect(stalled).toContain("3:05");
	});
});

describe("renderFleetGroup focused outputTail box", () => {
	test("keeps box borders aligned across empty lines, ANSI colors, and wide lines without exceeding width", () => {
		const theme = getTheme("aurora");
		const width = 40;
		const lines = renderFleetGroup(
			{
				id: "g1",
				source: "agent",
				label: "Fleet",
				workers: [
					{
						index: 0,
						workerType: "research",
						task: "inspect modules",
						phase: "running",
						outputTail: `\n\x1b[32mok line\x1b[0m\n${"w".repeat(80)}`,
					},
				],
			},
			width,
			theme,
			0,
		);
		const boxLines = lines.map(stripVTControlCharacters).filter((l) => l.trimStart().startsWith("│"));
		expect(boxLines.length).toBe(3);
		for (const boxLine of boxLines) {
			expect(ansiVisibleWidth(boxLine)).toBeLessThanOrEqual(width);
			expect(boxLine.trimEnd().endsWith("│")).toBe(true);
		}
		// All three │ rows share the exact same visible width (no empty-line or ANSI drift).
		const widths = boxLines.map((l) => ansiVisibleWidth(l));
		expect(new Set(widths).size).toBe(1);
	});
});
