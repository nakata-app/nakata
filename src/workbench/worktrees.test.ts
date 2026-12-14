import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createWorktree,
	listWorktrees,
	parseWorktrees,
	removeWorktree,
	type RunGit,
	type WorktreeRunResult,
} from "./worktrees.ts";

function fake(result: Partial<WorktreeRunResult> = {}): { run: RunGit; calls: string[][] } {
	const calls: string[][] = [];
	const run: RunGit = (_cwd, args) => {
		calls.push(args);
		return { stdout: result.stdout ?? "", stderr: result.stderr ?? "", exitCode: result.exitCode ?? 0 };
	};
	return { run, calls };
}

describe("parseWorktrees", () => {
	test("reads main + linked worktrees with branch, head, detached, locked", () => {
		const porcelain = [
			"worktree /repo",
			"HEAD abc123",
			"branch refs/heads/main",
			"",
			"worktree /repo-feature",
			"HEAD def456",
			"branch refs/heads/feature",
			"locked",
			"",
			"worktree /repo-detached",
			"HEAD 999999",
			"detached",
			"",
		].join("\n");
		const wts = parseWorktrees(porcelain);
		expect(wts).toHaveLength(3);
		expect(wts[0]).toMatchObject({ path: "/repo", branch: "main", main: true, detached: false });
		expect(wts[1]).toMatchObject({ path: "/repo-feature", branch: "feature", main: false, locked: true });
		expect(wts[2]).toMatchObject({ path: "/repo-detached", branch: null, detached: true, main: false });
	});

	test("empty output yields no worktrees", () => {
		expect(parseWorktrees("")).toEqual([]);
	});
});

describe("create/remove safety", () => {
	test("createWorktree validates the name (no traversal / flag injection)", () => {
		const { run, calls } = fake();
		createWorktree("/repo", "feat-x", { runGit: run });
		expect(calls[0]).toEqual(["worktree", "add", "-b", "feat-x", "../feat-x"]);
		expect(() => createWorktree("/repo", "../evil", { runGit: run })).toThrow(/invalid/);
		expect(() => createWorktree("/repo", "a b", { runGit: run })).toThrow(/invalid/);
		expect(() => createWorktree("/repo", "--force", { runGit: run })).toThrow(/invalid/);
	});

	test("removeWorktree refuses the main tree and omits --force by default", () => {
		const { run, calls } = fake();
		const main = { path: "/repo", branch: "main", head: "a", main: true, detached: false, locked: false };
		const linked = { path: "/repo-x", branch: "x", head: "b", main: false, detached: false, locked: false };
		expect(() => removeWorktree("/repo", main, false, { runGit: run })).toThrow(/main worktree/);
		removeWorktree("/repo", linked, false, { runGit: run });
		expect(calls[0]).toEqual(["worktree", "remove", "/repo-x"]);
		removeWorktree("/repo", linked, true, { runGit: run });
		expect(calls[1]).toContain("--force");
	});
});

// ── Live fixture: real repo, real worktree add/list/remove. ──
const cleanups: string[] = [];
afterEach(() => {
	for (const d of cleanups.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempRepo(): string {
	const dir = mkdtempSync(join(tmpdir(), "svelka-wt-"));
	cleanups.push(dir);
	const run = (args: string[]) => Bun.spawnSync({ cmd: ["git", ...args], cwd: dir });
	run(["init", "-q"]);
	run(["config", "user.email", "t@t.dev"]);
	run(["config", "user.name", "Tester"]);
	writeFileSync(join(dir, "f.txt"), "hi\n");
	run(["add", "."]);
	run(["commit", "-q", "-m", "root"]);
	return dir;
}

describe("worktrees on a real repo", () => {
	test("list → create → list → remove", () => {
		const cwd = tempRepo();
		const before = listWorktrees(cwd);
		expect(before).toHaveLength(1);
		expect(before[0]!.main).toBe(true);

		const res = createWorktree(cwd, "sidebranch");
		expect(res.exitCode).toBe(0);

		const after = listWorktrees(cwd);
		expect(after.length).toBe(2);
		const linked = after.find((w) => !w.main)!;
		expect(linked.branch).toBe("sidebranch");
		expect(existsSync(linked.path)).toBe(true);
		cleanups.push(linked.path);

		const removed = removeWorktree(cwd, linked, false);
		expect(removed.exitCode).toBe(0);
		expect(listWorktrees(cwd)).toHaveLength(1);
	});
});
