import { describe, expect, test } from "bun:test";
import { gitOrderedFiles } from "./board-tui.ts";
import type { GitStatus } from "./git-actions.ts";

// The git panel lists staged files first, then the rest — the same order
// git-view renders — so the TUI focus index maps 1:1 to what the user sees.
// This helper is the single source of that ordering; lock it here.
describe("gitOrderedFiles (git panel focus ordering)", () => {
	test("null status yields no files", () => {
		expect(gitOrderedFiles(null)).toEqual([]);
	});

	test("staged files come before unstaged/untracked ones", () => {
		const status: GitStatus = {
			branch: "main",
			ahead: 0,
			behind: 0,
			clean: false,
			files: [
				{ path: "unstaged.ts", code: " M", staged: false, unstaged: true },
				{ path: "staged.ts", code: "M ", staged: true, unstaged: false },
				{ path: "new.ts", code: "??", staged: false, unstaged: true },
			],
		};
		const order = gitOrderedFiles(status).map((f) => f.path);
		expect(order[0]).toBe("staged.ts");
		expect(order).toContain("unstaged.ts");
		expect(order).toContain("new.ts");
		// Every staged file precedes every non-staged file.
		const lastStaged = order.findIndex((p) => p === "staged.ts");
		const firstUnstaged = Math.min(order.indexOf("unstaged.ts"), order.indexOf("new.ts"));
		expect(lastStaged).toBeLessThan(firstUnstaged);
	});
});
