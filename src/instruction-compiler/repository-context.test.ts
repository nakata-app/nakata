import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	clearRepositoryContextCache,
	extractRepositoryRules,
	gatherRepositoryFacts,
} from "./repository-context.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function runGit(cwd: string, args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "test@example.com",
		},
	}).trim();
}

afterEach(() => {
	clearRepositoryContextCache();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("extractRepositoryRules stat-validated cache", () => {
	test("invalidates immediately on same-size in-place edit and isolates returned array mutations", () => {
		const dir = makeTempDir("ic-rules-");
		const agentsPath = join(dir, "AGENTS.md");
		writeFileSync(agentsPath, "- Always use alpha mode in tests.\n");

		const first = extractRepositoryRules(dir);
		expect(first).toEqual(["Always use alpha mode in tests."]);

		// Mutating caller's returned array must never poison the cache.
		first.push("POISONED RULE");
		expect(extractRepositoryRules(dir)).toEqual(["Always use alpha mode in tests."]);

		// Overwrite with identical byte length; stat mtimeNs/ctimeNs must still invalidate.
		writeFileSync(agentsPath, "- Always use bravo mode in tests.\n");
		expect(extractRepositoryRules(dir)).toEqual(["Always use bravo mode in tests."]);
	});

	test("detects newly added secondary rule files and deletions", () => {
		const dir = makeTempDir("ic-rules-multi-");
		expect(extractRepositoryRules(dir)).toEqual([]);

		mkdirSync(join(dir, ".svelka"), { recursive: true });
		writeFileSync(join(dir, ".svelka", "rules.md"), "- Never commit secrets to git.\n");
		expect(extractRepositoryRules(dir)).toEqual(["Never commit secrets to git."]);

		rmSync(join(dir, ".svelka", "rules.md"));
		expect(extractRepositoryRules(dir)).toEqual([]);
	});
});

describe("gatherRepositoryFacts single-spawn & invalidation", () => {
	test("reports branch, dirty tree, lockfile, and invalidates on branch switch, untracked file, and detach", async () => {
		const dir = makeTempDir("ic-git-facts-");
		runGit(dir, ["init", "-b", "main"]);
		writeFileSync(join(dir, "bun.lock"), "");
		writeFileSync(join(dir, "README.md"), "hello\n");
		runGit(dir, ["add", "."]);
		runGit(dir, ["commit", "-m", "init"]);

		const clean = await gatherRepositoryFacts(dir);
		expect(clean).toContain("Uses bun (bun.lock present).");
		expect(clean).toContain("Current branch: main.");
		expect(clean.some((f) => f.includes("uncommitted"))).toBe(false);

		// Returned array mutation must not poison cache.
		clean.push("POISONED FACT");
		const cachedClean = await gatherRepositoryFacts(dir);
		expect(cachedClean).not.toContain("POISONED FACT");

		// Creating an untracked file changes cwd mtime -> immediate invalidation.
		writeFileSync(join(dir, "dirty.txt"), "uncommitted\n");
		const dirty = await gatherRepositoryFacts(dir);
		expect(dirty).toContain("Working tree has 1 uncommitted change(s) — preserve unrelated edits.");

		// Switching branch updates .git/HEAD -> immediate invalidation.
		runGit(dir, ["checkout", "-b", "feat/perf"]);
		const switched = await gatherRepositoryFacts(dir);
		expect(switched).toContain("Current branch: feat/perf.");

		// Detached HEAD must omit "Current branch:".
		const sha = runGit(dir, ["rev-parse", "HEAD"]);
		runGit(dir, ["checkout", "--detach", sha]);
		const detached = await gatherRepositoryFacts(dir);
		expect(detached.some((f) => f.startsWith("Current branch:"))).toBe(false);
	});

	test("handles git worktrees (.git file) and invalidates on branch change", async () => {
		const mainRepo = makeTempDir("ic-git-wt-main-");
		const wtParent = makeTempDir("ic-git-wt-child-");
		const wtDir = join(wtParent, "wt");

		runGit(mainRepo, ["init", "-b", "main"]);
		writeFileSync(join(mainRepo, "a.txt"), "a\n");
		runGit(mainRepo, ["add", "."]);
		runGit(mainRepo, ["commit", "-m", "init"]);
		runGit(mainRepo, ["worktree", "add", "-b", "wt-branch-1", wtDir]);

		const facts1 = await gatherRepositoryFacts(wtDir);
		expect(facts1).toContain("Current branch: wt-branch-1.");

		runGit(wtDir, ["checkout", "-b", "wt-branch-2"]);
		const facts2 = await gatherRepositoryFacts(wtDir);
		expect(facts2).toContain("Current branch: wt-branch-2.");
	});

	test("already-aborted signal still throws AbortError even when cwd is warm in cache", async () => {
		const dir = makeTempDir("ic-git-abort-");
		runGit(dir, ["init", "-b", "main"]);
		writeFileSync(join(dir, "f.txt"), "x\n");
		runGit(dir, ["add", "."]);
		runGit(dir, ["commit", "-m", "init"]);

		await gatherRepositoryFacts(dir);
		const ac = new AbortController();
		ac.abort();
		await expect(gatherRepositoryFacts(dir, { signal: ac.signal })).rejects.toMatchObject({
			name: "AbortError",
		});
	});
});
