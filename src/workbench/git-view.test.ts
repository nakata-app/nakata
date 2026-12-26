import { describe, expect, test } from "bun:test";
import { gitLines, type GitViewState } from "./git-view.ts";
import type { GitStatus } from "./git-actions.ts";
import { ansiVisibleWidth } from "../tui2/markdown.ts";

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

function state(status: GitStatus, over: Partial<GitViewState> = {}): GitViewState {
	return { status, focusFile: 0, width: 80, height: 20, ...over };
}

function dirtyStatus(): GitStatus {
	return {
		branch: "main",
		ahead: 2,
		behind: 1,
		clean: false,
		files: [
			{ path: "a.ts", code: "M ", staged: true, unstaged: false },
			{ path: "b.ts", code: " M", staged: false, unstaged: true },
			{ path: "c.ts", code: "??", staged: false, unstaged: true },
		],
	};
}

describe("gitLines", () => {
	test("header shows branch and ahead/behind counts", () => {
		const out = gitLines(state(dirtyStatus())).map(strip).join("\n");
		expect(out).toContain("git");
		expect(out).toContain("main");
		expect(out).toContain("↑2");
		expect(out).toContain("↓1");
	});

	test("clean tree renders the clean message, no files", () => {
		const clean: GitStatus = { branch: "main", ahead: 0, behind: 0, clean: true, files: [] };
		const out = gitLines(state(clean)).map(strip).join("\n");
		expect(out).toContain("working tree clean");
		expect(out).not.toContain("a.ts");
	});

	test("staged files are listed before unstaged ones", () => {
		const out = gitLines(state(dirtyStatus())).map(strip);
		const ai = out.findIndex((l) => l.includes("a.ts")); // staged
		const bi = out.findIndex((l) => l.includes("b.ts")); // unstaged
		expect(ai).toBeGreaterThanOrEqual(0);
		expect(ai).toBeLessThan(bi);
	});

	test("focused file gets the caret marker", () => {
		const out = gitLines(state(dirtyStatus(), { focusFile: 0 })).map(strip);
		const focused = out.find((l) => l.includes("a.ts"));
		expect(focused).toContain("›");
	});

	test("commit prompt takes over the status line", () => {
		const out = gitLines(
			state(dirtyStatus(), { commitPrompt: { message: "fix: the thing" } }),
		)
			.map(strip)
			.join("\n");
		expect(out).toContain("commit:");
		expect(out).toContain("fix: the thing");
	});

	test("status legend reports changed and staged counts", () => {
		const out = gitLines(state(dirtyStatus())).map(strip).join("\n");
		expect(out).toContain("3 changed");
		expect(out).toContain("1 staged");
	});

	test("overflowing file list never exceeds the allocated height", () => {
		const files = Array.from({ length: 30 }, (_, i) => ({
			path: `file-${i}.ts`,
			code: " M",
			staged: false,
			unstaged: true,
		}));
		const out = gitLines(state({ ...dirtyStatus(), files }, { height: 10 }));
		expect(out.length).toBeLessThanOrEqual(10);
		expect(out.map(strip).join("\n")).toContain("more");
	});

	test("every rendered line stays within the given VISIBLE width", () => {
		// Measure the same way the renderer does (ansiVisibleWidth), since some
		// glyphs (arrows, ellipsis) are not one JS char per visible cell.
		const out = gitLines(state(dirtyStatus(), { width: 50 }));
		for (const line of out) {
			expect(ansiVisibleWidth(line)).toBeLessThanOrEqual(50);
		}
	});
});
