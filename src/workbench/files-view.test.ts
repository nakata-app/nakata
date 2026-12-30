import { describe, expect, test } from "bun:test";
import { filesLines, type FilesViewState } from "./files-view.ts";
import type { WorkbenchChange, WorkbenchDiff } from "./snapshot.ts";
import { ansiVisibleWidth } from "../tui2/markdown.ts";

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

function state(
	changes: WorkbenchChange[],
	diff: WorkbenchDiff,
	over: Partial<FilesViewState> = {},
): FilesViewState {
	return { changes, diff, focus: 0, width: 70, height: 24, ...over };
}

function sampleChanges(): WorkbenchChange[] {
	return [
		{ path: "src/a.ts", status: "M", tracked: true },
		{ path: "new.ts", status: "??", tracked: false },
	];
}

function sampleDiff(): WorkbenchDiff {
	return {
		path: "src/a.ts",
		content: ["@@ -1,3 +1,3 @@", "-const x = 1;", "+const x = 2;", " unchanged"].join("\n"),
		truncated: false,
	};
}

describe("filesLines", () => {
	test("lists changed files with markers", () => {
		const out = filesLines(state(sampleChanges(), sampleDiff())).map(strip).join("\n");
		expect(out).toContain("files");
		expect(out).toContain("2 changed");
		expect(out).toContain("src/a.ts");
		expect(out).toContain("new.ts");
	});

	test("previews the selected file's diff", () => {
		const out = filesLines(state(sampleChanges(), sampleDiff())).map(strip).join("\n");
		expect(out).toContain("@@ -1,3 +1,3 @@");
		expect(out).toContain("-const x = 1;");
		expect(out).toContain("+const x = 2;");
	});

	test("clean tree shows a placeholder", () => {
		const out = filesLines(state([], { content: "clean", truncated: false })).map(strip).join("\n");
		expect(out).toContain("working tree clean");
	});

	test("focused file gets the caret", () => {
		const out = filesLines(state(sampleChanges(), sampleDiff(), { focus: 1 })).map(strip);
		const line = out.find((l) => l.includes("new.ts"));
		expect(line).toContain("›");
	});

	test("added/removed diff lines are coloured differently", () => {
		const raw = filesLines(state(sampleChanges(), sampleDiff()));
		const added = raw.find((l) => strip(l).includes("+const x = 2;"))!;
		const removed = raw.find((l) => strip(l).includes("-const x = 1;"))!;
		// Different colour escapes → the two lines are not painted identically.
		expect(added).not.toBe(removed);
		expect(added).toContain("\x1b[");
		expect(removed).toContain("\x1b[");
	});

	test("every line fits the visible width", () => {
		const out = filesLines(state(sampleChanges(), sampleDiff(), { width: 46 }));
		for (const line of out) expect(ansiVisibleWidth(line)).toBeLessThanOrEqual(46);
	});

	test("huge diffs slice only visible top lines", () => {
		const huge = Array.from({ length: 5000 }, (_, i) => `+line_${i}`).join("\n");
		const out = filesLines(state(sampleChanges(), { path: "big.ts", content: huge, truncated: false }, { height: 20 })).map(strip).join("\n");
		expect(out).toContain("+line_0");
		expect(out).not.toContain("+line_4999");
	});
});
