import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	commit,
	diff,
	parseStatus,
	runAction,
	stage,
	status,
	unstage,
	type GitRunResult,
	type RunGit,
} from "./git-actions.ts";

// A recording fake: captures every argv the engine tries to run and returns a
// scripted result, so tests assert on the EXACT git command without spawning.
function fakeRunGit(result: Partial<GitRunResult> = {}): { run: RunGit; calls: string[][] } {
	const calls: string[][] = [];
	const run: RunGit = (_cwd, args) => {
		calls.push(args);
		return { stdout: result.stdout ?? "", stderr: result.stderr ?? "", exitCode: result.exitCode ?? 0 };
	};
	return { run, calls };
}

describe("git-actions whitelist", () => {
	test("allowed subcommands spawn; disallowed ones throw before spawning", () => {
		const { run, calls } = fakeRunGit();
		expect(() => runAction("/x", ["status"], { runGit: run })).not.toThrow();
		// Dangerous / out-of-scope subcommands are rejected without a spawn.
		expect(() => runAction("/x", ["push"], { runGit: run })).toThrow(/not allowed/);
		expect(() => runAction("/x", ["reset", "--hard"], { runGit: run })).toThrow(/not allowed/);
		expect(() => runAction("/x", ["clean", "-fd"], { runGit: run })).toThrow(/not allowed/);
		expect(() => runAction("/x", [], { runGit: run })).toThrow(/not allowed/);
		// Only the one allowed call reached the runner.
		expect(calls).toEqual([["status"]]);
	});

	test("paths and messages are passed as argv, never interpolated", () => {
		const { run, calls } = fakeRunGit();
		stage("/x", ["a b.ts", "c;rm -rf.ts"], { runGit: run });
		commit("/x", "msg with $(evil) and ; semicolons", { runGit: run });
		unstage("/x", ["d.ts"], { runGit: run });
		expect(calls[0]).toEqual(["add", "--", "a b.ts", "c;rm -rf.ts"]);
		expect(calls[1]).toEqual(["commit", "-m", "msg with $(evil) and ; semicolons"]);
		expect(calls[2]).toEqual(["restore", "--staged", "--", "d.ts"]);
	});

	test("empty stage/unstage is a no-op; empty commit message throws", () => {
		const { run, calls } = fakeRunGit();
		expect(stage("/x", [], { runGit: run }).exitCode).toBe(0);
		expect(unstage("/x", [], { runGit: run }).exitCode).toBe(0);
		expect(calls).toHaveLength(0); // nothing spawned
		expect(() => commit("/x", "   ", { runGit: run })).toThrow(/message is required/);
	});

	test("diff uses --cached only when staged", () => {
		const { run, calls } = fakeRunGit({ stdout: "diff-body" });
		expect(diff("/x", "f.ts", false, { runGit: run })).toBe("diff-body");
		expect(diff("/x", "f.ts", true, { runGit: run })).toBe("diff-body");
		expect(calls[0]).not.toContain("--cached");
		expect(calls[1]).toContain("--cached");
	});
});

describe("parseStatus", () => {
	test("reads branch, ahead/behind, and per-file staged/unstaged flags", () => {
		const porcelain = [
			"## main...origin/main [ahead 1, behind 2]",
			"M  staged-only.ts",
			" M unstaged-only.ts",
			"MM both.ts",
			"?? new.ts",
			"R  old.ts -> renamed.ts",
			"",
		].join("\n");
		const s = parseStatus(porcelain);
		expect(s.branch).toBe("main");
		expect(s.ahead).toBe(1);
		expect(s.behind).toBe(2);
		expect(s.clean).toBe(false);
		const by = Object.fromEntries(s.files.map((f) => [f.path, f]));
		expect(by["staged-only.ts"]).toMatchObject({ staged: true, unstaged: false });
		expect(by["unstaged-only.ts"]).toMatchObject({ staged: false, unstaged: true });
		expect(by["both.ts"]).toMatchObject({ staged: true, unstaged: true });
		expect(by["new.ts"]).toMatchObject({ staged: false, unstaged: true });
		// A rename keeps the NEW path.
		expect(by["renamed.ts"]).toMatchObject({ staged: true });
	});

	test("a clean tree reports clean with no files", () => {
		const s = parseStatus("## main\n");
		expect(s.branch).toBe("main");
		expect(s.clean).toBe(true);
		expect(s.files).toHaveLength(0);
	});
});

// ── Live fixture: a throwaway real repo proves stage → commit end to end. ──
const cleanups: string[] = [];
afterEach(() => {
	for (const d of cleanups.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempRepo(): string {
	const dir = mkdtempSync(join(tmpdir(), "svelka-git-actions-"));
	cleanups.push(dir);
	const run = (args: string[]) => Bun.spawnSync({ cmd: ["git", ...args], cwd: dir });
	run(["init", "-q"]);
	run(["config", "user.email", "t@t.dev"]);
	run(["config", "user.name", "Tester"]);
	run(["commit", "--allow-empty", "-q", "-m", "root"]);
	return dir;
}

describe("git-actions on a real repo", () => {
	test("status → stage → commit reflects reality", () => {
		const cwd = tempRepo();
		writeFileSync(join(cwd, "hello.ts"), "export const x = 1;\n");

		const before = status(cwd);
		expect(before.clean).toBe(false);
		expect(before.files.some((f) => f.path === "hello.ts" && f.unstaged)).toBe(true);

		stage(cwd, ["hello.ts"]);
		const staged = status(cwd);
		expect(staged.files.some((f) => f.path === "hello.ts" && f.staged)).toBe(true);

		const res = commit(cwd, "add hello");
		expect(res.exitCode).toBe(0);
		expect(status(cwd).clean).toBe(true);
	});
});
