import { describe, expect, test } from "bun:test";
import { worktreesLines, type WorktreesViewState } from "./worktrees-view.ts";
import type { Worktree } from "./worktrees.ts";
import { ansiVisibleWidth } from "../tui2/markdown.ts";

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

function state(worktrees: Worktree[], over: Partial<WorktreesViewState> = {}): WorktreesViewState {
	return { worktrees, focus: 0, width: 80, height: 20, ...over };
}

function sample(): Worktree[] {
	return [
		{ path: "/repo", branch: "main", head: "a", main: true, detached: false, locked: false },
		{ path: "/repo-feat", branch: "feat", head: "b", main: false, detached: false, locked: true },
		{ path: "/repo-det", branch: null, head: "c", main: false, detached: true, locked: false },
	];
}

describe("worktreesLines", () => {
	test("lists each worktree by its short name and branch", () => {
		const out = worktreesLines(state(sample())).map(strip).join("\n");
		expect(out).toContain("repo");
		expect(out).toContain("main");
		expect(out).toContain("repo-feat");
		expect(out).toContain("feat");
	});

	test("marks the main worktree, locked, and detached states", () => {
		const out = worktreesLines(state(sample())).map(strip).join("\n");
		expect(out).toContain("[main]");
		expect(out).toContain("locked");
		expect(out).toContain("(detached)");
	});

	test("empty list renders a placeholder", () => {
		const out = worktreesLines(state([])).map(strip).join("\n");
		expect(out).toContain("no worktrees");
	});

	test("focused worktree gets the caret", () => {
		const out = worktreesLines(state(sample(), { focus: 1 })).map(strip);
		const line = out.find((l) => l.includes("repo-feat"));
		expect(line).toContain("›");
	});

	test("create prompt takes over the status line", () => {
		const out = worktreesLines(state(sample(), { createPrompt: "hotfix" }))
			.map(strip)
			.join("\n");
		expect(out).toContain("new worktree:");
		expect(out).toContain("hotfix");
	});

	test("legend counts total and linked worktrees", () => {
		const out = worktreesLines(state(sample())).map(strip).join("\n");
		expect(out).toContain("3 worktrees");
		expect(out).toContain("2 linked");
	});

	test("every line fits the visible width", () => {
		const out = worktreesLines(state(sample(), { width: 46 }));
		for (const line of out) expect(ansiVisibleWidth(line)).toBeLessThanOrEqual(46);
	});
});
