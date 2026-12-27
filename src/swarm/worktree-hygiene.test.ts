import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	cleanupTaskWorktree,
	commitAndMergeWorktree,
	createTaskWorktree,
	findConflictMarkedFiles,
	hasUnresolvedConflictMarkers,
} from "./worktree.ts";

function git(cwd: string, args: string[]): string {
	const res = spawnSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
	});
	if (res.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
	}
	return (res.stdout ?? "").trim();
}

function makeTempGitRepo(): string {
	const dir = mkdtempSync(join(tmpdir(), "nakata-wt-hygiene-"));
	git(dir, ["init", "-b", "main"]);
	git(dir, ["config", "user.name", "tester"]);
	git(dir, ["config", "user.email", "tester@nakata.local"]);
	writeFileSync(join(dir, "README.md"), "# Seed\n");
	git(dir, ["add", "."]);
	git(dir, ["commit", "-m", "initial"]);
	return dir;
}

describe("worktree conflict-marker scanner", () => {
	test("does NOT false-positive on Markdown setext headings (=======) or bare quotes", () => {
		const md = "Release Notes\n=======\n\n> quoted note\n\nSection Two\n=========\n";
		expect(hasUnresolvedConflictMarkers(md)).toBe(false);
	});

	test("detects standard, diff3, CRLF, and >7-char git conflict markers", () => {
		const standard = "a\n<<<<<<< HEAD\nfoo\n=======\nbar\n>>>>>>> branch\n";
		const crlf = "a\r\n<<<<<<< HEAD\r\nfoo\r\n=======\r\nbar\r\n>>>>>>> branch\r\n";
		const diff3 = "a\n||||||| base\nold\n=======\nnew\n>>>>>>> branch\n";
		const customLen = "a\n<<<<<<<<<< HEAD\nfoo\n==========\nbar\n>>>>>>>>>> branch\n";
		expect(hasUnresolvedConflictMarkers(standard)).toBe(true);
		expect(hasUnresolvedConflictMarkers(crlf)).toBe(true);
		expect(hasUnresolvedConflictMarkers(diff3)).toBe(true);
		expect(hasUnresolvedConflictMarkers(customLen)).toBe(true);
	});
});

describe("worktree merge hygiene (real git repo)", () => {
	test("allows clean Markdown files with ======= underlines to merge cleanly", async () => {
		const repo = makeTempGitRepo();
		const home = mkdtempSync(join(tmpdir(), "nakata-wt-home-"));
		const prevHome = process.env.SVELKA_RUNTIME_HOME;
		process.env.SVELKA_RUNTIME_HOME = home;
		try {
			const wt = createTaskWorktree(repo, "hygiene-md", 1);
			writeFileSync(join(wt.path, "CHANGELOG.md"), "Version 2\n=======\n\nAll good.\n");
			const res = await commitAndMergeWorktree(wt, "add changelog");
			expect(res.status).toBe("merged");
			expect(existsSync(join(repo, "CHANGELOG.md"))).toBe(true);
		} finally {
			if (prevHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
			else process.env.SVELKA_RUNTIME_HOME = prevHome;
			rmSync(repo, { recursive: true, force: true });
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("refuses to commit & merge a worktree file containing unresolved git conflict markers", async () => {
		const repo = makeTempGitRepo();
		const home = mkdtempSync(join(tmpdir(), "nakata-wt-home-"));
		const prevHome = process.env.SVELKA_RUNTIME_HOME;
		process.env.SVELKA_RUNTIME_HOME = home;
		try {
			const wt = createTaskWorktree(repo, "hygiene-conflict", 2);
			writeFileSync(
				join(wt.path, "broken.ts"),
				"export const x = 1;\n<<<<<<< HEAD\nconst a = 1;\n=======\nconst a = 2;\n>>>>>>> other\n",
			);
			expect(findConflictMarkedFiles(wt.path, ["broken.ts"])).toEqual(["broken.ts"]);
			const res = await commitAndMergeWorktree(wt, "broken merge");
			expect(res.status).toBe("conflict");
			if (res.status === "conflict") {
				expect(res.detail).toContain("Unresolved git conflict markers");
				expect(res.detail).toContain("broken.ts");
			}
			// Main repo stays untouched
			expect(existsSync(join(repo, "broken.ts"))).toBe(false);
			cleanupTaskWorktree(wt, true);
		} finally {
			if (prevHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
			else process.env.SVELKA_RUNTIME_HOME = prevHome;
			rmSync(repo, { recursive: true, force: true });
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("excludes embedded nested git repositories so git add -A never commits mode-160000 gitlinks", async () => {
		const repo = makeTempGitRepo();
		const home = mkdtempSync(join(tmpdir(), "nakata-wt-home-"));
		const prevHome = process.env.SVELKA_RUNTIME_HOME;
		process.env.SVELKA_RUNTIME_HOME = home;
		try {
			const wt = createTaskWorktree(repo, "hygiene-gitlink", 3);
			// Create a legitimate edit AND a stray nested git repo inside the worktree
			writeFileSync(join(wt.path, "feature.ts"), "export const ok = true;\n");
			const nested = join(wt.path, "scratch-nested-repo");
			mkdirSync(nested, { recursive: true });
			git(nested, ["init", "-b", "main"]);
			git(nested, ["config", "user.name", "nested"]);
			git(nested, ["config", "user.email", "nested@local"]);
			writeFileSync(join(nested, "a.txt"), "hello\n");
			git(nested, ["add", "."]);
			git(nested, ["commit", "-m", "nested init"]);

			const res = await commitAndMergeWorktree(wt, "add feature without gitlink");
			expect(res.status).toBe("merged");
			expect(existsSync(join(repo, "feature.ts"))).toBe(true);
			// Verify no mode-160000 gitlink was committed into main
			const lsTree = git(repo, ["ls-tree", "-r", "HEAD"]);
			expect(lsTree).not.toContain("160000");
			expect(lsTree).not.toContain("scratch-nested-repo");
		} finally {
			if (prevHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
			else process.env.SVELKA_RUNTIME_HOME = prevHome;
			rmSync(repo, { recursive: true, force: true });
			rmSync(home, { recursive: true, force: true });
		}
	});
});
