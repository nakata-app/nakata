import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import {
	guardRepoWriterLease,
	releaseRepoWriterLease,
} from "./repo-writer-lease.ts";
import type { ToolContext } from "./types.ts";

const cleanup: string[] = [];
afterEach(() => {
	for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function repo(): string {
	const root = mkdtempSync(join(tmpdir(), "nakata-writer-lease-"));
	cleanup.push(root);
	git(root, ["init"]);
	git(root, ["config", "user.name", "test"]);
	git(root, ["config", "user.email", "test@example.invalid"]);
	writeFileSync(join(root, "x.txt"), "x\n");
	git(root, ["add", "x.txt"]);
	git(root, ["commit", "-m", "init"]);
	return root;
}

function ctx(cwd: string): ToolContext {
	return { cwd, env: {}, readFileState: new Map() } as ToolContext;
}

test("primary checkout mutation acquires a process lease", () => {
	const root = repo();
	const c = ctx(root);
	expect(guardRepoWriterLease("Write", { file_path: join(root, "x.txt") }, c)).toBeNull();
	expect(c.env.NAKATA_REPO_WRITER_TOKEN).toBeTruthy();
	const common = git(root, ["rev-parse", "--git-common-dir"]);
	const owner = JSON.parse(readFileSync(join(root, common, ".nakata-writer-lease", "owner.json"), "utf8"));
	expect(owner.pid).toBe(process.pid);
	releaseRepoWriterLease(root);
});

test("read-only Bash does not acquire the canonical writer lease", () => {
	const root = repo();
	const c = ctx(root);
	expect(guardRepoWriterLease("Bash", { command: "pwd" }, c)).toBeNull();
	expect(c.env.NAKATA_REPO_WRITER_TOKEN).toBeUndefined();
});

test("linked worktree mutations do not contend on the primary writer lease", () => {
	const root = repo();
	const linked = root + "-linked";
	cleanup.push(linked);
	git(root, ["worktree", "add", "-b", "peer-test", linked]);
	const c = ctx(linked);
	expect(guardRepoWriterLease("Write", { file_path: join(linked, "x.txt") }, c)).toBeNull();
	expect(c.env.NAKATA_REPO_WRITER_TOKEN).toBeUndefined();
});

test("live foreign owner blocks primary mutation", () => {
	const root = repo();
	const common = git(root, ["rev-parse", "--git-common-dir"]);
	const dir = join(root, common, ".nakata-writer-lease");
	const first = ctx(root);
	expect(guardRepoWriterLease("Write", {}, first)).toBeNull();
	const ownerPath = join(dir, "owner.json");
	const owner = JSON.parse(readFileSync(ownerPath, "utf8"));
	writeFileSync(ownerPath, JSON.stringify({ ...owner, token: "foreign-live-token" }));
	const second = ctx(root);
	expect(guardRepoWriterLease("Edit", {}, second)).toContain("owned by another writer");
	rmSync(dir, { recursive: true, force: true });
});
