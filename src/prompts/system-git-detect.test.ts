import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeSimpleEnvInfo, isGitDirectorySync } from "./system.ts";

const tempDirs: string[] = [];
const prevGitDir = process.env.GIT_DIR;
const prevCeilings = process.env.GIT_CEILING_DIRECTORIES;

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "nakata-git-detect-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	if (prevGitDir === undefined) delete process.env.GIT_DIR;
	else process.env.GIT_DIR = prevGitDir;
	if (prevCeilings === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
	else process.env.GIT_CEILING_DIRECTORIES = prevCeilings;
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("isGitDirectorySync", () => {
	test("detects standard git repo and nested subdirectories without spawning git", () => {
		const root = makeTempDir();
		mkdirSync(join(root, ".git"), { recursive: true });
		writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
		const nested = join(root, "a", "b", "c");
		mkdirSync(nested, { recursive: true });

		expect(isGitDirectorySync(root)).toBe(true);
		expect(isGitDirectorySync(nested)).toBe(true);
	});

	test("detects git worktree (.git pointer file)", () => {
		const root = makeTempDir();
		writeFileSync(join(root, ".git"), "gitdir: /some/repo/.git/worktrees/wt\n");
		const nested = join(root, "src");
		mkdirSync(nested, { recursive: true });

		expect(isGitDirectorySync(root)).toBe(true);
		expect(isGitDirectorySync(nested)).toBe(true);
	});

	test("detects bare repositories", () => {
		const bare = makeTempDir();
		writeFileSync(join(bare, "HEAD"), "ref: refs/heads/main\n");
		mkdirSync(join(bare, "objects"));
		mkdirSync(join(bare, "refs"));

		expect(isGitDirectorySync(bare)).toBe(true);
	});

	test("returns false outside git repositories, for empty bogus .git dirs, and for missing dirs", () => {
		const plain = makeTempDir();
		expect(isGitDirectorySync(plain)).toBe(false);

		const bogus = makeTempDir();
		mkdirSync(join(bogus, ".git"));
		expect(isGitDirectorySync(bogus)).toBe(false);

		expect(isGitDirectorySync(join(plain, "does-not-exist"))).toBe(false);
	});

	test("honors GIT_CEILING_DIRECTORIES", () => {
		const root = makeTempDir();
		mkdirSync(join(root, ".git"));
		writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
		const child = join(root, "sub", "leaf");
		mkdirSync(child, { recursive: true });

		process.env.GIT_CEILING_DIRECTORIES = root;
		expect(isGitDirectorySync(child)).toBe(false);
	});

	test("computeSimpleEnvInfo renders Is a git repository accurately", async () => {
		const plain = makeTempDir();
		const out = await computeSimpleEnvInfo("deepseek-v4.1-flash", undefined, plain);
		expect(out).toContain("Is a git repository: false");
	});
});
