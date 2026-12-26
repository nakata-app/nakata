import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface WorktreeHandle {
	repoRoot: string;
	path: string;
	branch: string;
	runId: string;
	writerTaskId: number;
}

export type WorktreeMergeResult =
	| { status: "merged"; branch: string; commits: number }
	| { status: "noop"; branch: string }
	| { status: "conflict"; branch: string; path: string; detail: string };

export type WorktreePreserveResult =
	| { status: "empty" }
	| { status: "branch"; branch: string; commits: number }
	| { status: "directory"; branch: string; path: string; detail: string };

function runGit(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
	const res = spawnSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
	});
	return {
		ok: res.status === 0,
		stdout: (res.stdout ?? "").trim(),
		stderr: (res.stderr ?? "").trim(),
	};
}

/**
 * Resolve the enclosing git repository root if `cwd` is inside a git repo with
 * at least one commit (HEAD resolvable). Returns null otherwise.
 */
export function resolveGitRepoRoot(cwd: string): string | null {
	const top = runGit(cwd, ["rev-parse", "--show-toplevel"]);
	if (!top.ok || !top.stdout) return null;
	const head = runGit(top.stdout, ["rev-parse", "--verify", "HEAD"]);
	if (!head.ok) return null;
	return top.stdout;
}

function worktreesBaseDir(): string {
	const home = process.env.NAKATA_RUNTIME_HOME ?? process.env.SVELKA_RUNTIME_HOME ?? join(homedir(), ".nakata");
	const base = join(home, "swarm-worktrees");
	mkdirSync(base, { recursive: true, mode: 0o700 });
	return base;
}

/**
 * Symlink gitignored node_modules directories (root and up to depth 2, e.g. web/node_modules)
 * so JS/TS builds and tests run inside the worktree without reinstalling dependencies
 * or filling the disk.
 */
function symlinkIgnoredNodeModules(repoRoot: string, worktreePath: string): void {
	const relDirs: string[] = [];
	const walk = (relParent: string, depth: number) => {
		const candidate = relParent ? join(relParent, "node_modules") : "node_modules";
		if (existsSync(join(repoRoot, candidate))) relDirs.push(candidate);
		if (depth >= 2) return;
		let entries;
		try {
			entries = readdirSync(relParent ? join(repoRoot, relParent) : repoRoot, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			if (
				entry.name === ".git" ||
				entry.name === ".nakata" ||
				entry.name === ".svelka" ||
				entry.name === "node_modules"
			) {
				continue;
			}
			walk(relParent ? join(relParent, entry.name) : entry.name, depth + 1);
		}
	};
	walk("", 0);

	for (const rel of relDirs) {
		const parentModules = join(repoRoot, rel);
		const childModules = join(worktreePath, rel);
		if (existsSync(childModules)) continue;
		const ignored =
			runGit(worktreePath, ["check-ignore", "-q", `${rel}/`]).ok ||
			runGit(repoRoot, ["check-ignore", "-q", rel]).ok;
		if (!ignored) continue;
		try {
			mkdirSync(dirname(childModules), { recursive: true });
			symlinkSync(parentModules, childModules, "dir");
		} catch {
			/* best-effort convenience link */
		}
	}
}

/**
 * Create an isolated git worktree on a dedicated branch rooted at current HEAD,
 * stored outside the repository so it never pollutes the main repo's status.
 */
export function createTaskWorktree(
	repoRoot: string,
	runId: string,
	writerTaskId: number,
): WorktreeHandle {
	const repoHash = createHash("sha256").update(repoRoot).digest("hex").slice(0, 8);
	const shortRun = runId.slice(0, 8);
	const branch = `swarm/${shortRun}/t${writerTaskId}`;
	const path = join(worktreesBaseDir(), `${repoHash}-${shortRun}-t${writerTaskId}`);
	if (existsSync(path)) {
		rmSync(path, { recursive: true, force: true });
		runGit(repoRoot, ["worktree", "prune"]);
	}
	const added = runGit(repoRoot, ["worktree", "add", "-b", branch, path, "HEAD"]);
	if (!added.ok) {
		throw new Error(`Failed to create swarm worktree (${branch}): ${added.stderr || added.stdout}`);
	}
	symlinkIgnoredNodeModules(repoRoot, path);
	return { repoRoot, path, branch, runId, writerTaskId };
}

/** Clean up a temporary swarm worktree (and optionally its branch). Never throws. */
export function cleanupTaskWorktree(handle: WorktreeHandle, deleteBranch = true): void {
	try {
		const removed = runGit(handle.repoRoot, ["worktree", "remove", "--force", handle.path]);
		if (!removed.ok && existsSync(handle.path)) {
			rmSync(handle.path, { recursive: true, force: true });
			runGit(handle.repoRoot, ["worktree", "prune"]);
		}
	} catch {
		try {
			if (existsSync(handle.path)) rmSync(handle.path, { recursive: true, force: true });
		} catch {
			/* best-effort */
		}
	}
	if (deleteBranch) {
		try {
			runGit(handle.repoRoot, ["branch", "-D", handle.branch]);
		} catch {
			/* best-effort */
		}
	}
}

// Per-repository async lock serializing ONLY the fast git commit+merge step so
// parallel workers never race on the main repository's HEAD/index.
const mergeLocks = new Map<string, Promise<void>>();

async function withRepoMergeLock<T>(repoRoot: string, fn: () => Promise<T> | T): Promise<T> {
	const prev = mergeLocks.get(repoRoot) ?? Promise.resolve();
	let release!: () => void;
	const next = new Promise<void>((resolve) => {
		release = resolve;
	});
	const chained = prev.then(() => next);
	mergeLocks.set(repoRoot, chained);
	await prev;
	try {
		return await fn();
	} finally {
		release();
		if (mergeLocks.get(repoRoot) === chained) mergeLocks.delete(repoRoot);
	}
}

type DirtyCommitResult =
	| { ok: true; commits: number }
	| { ok: false; detail: string };

function commitDirtyWorktreeChanges(
	handle: WorktreeHandle,
	commitMessage: string,
	noVerify: boolean,
): DirtyCommitResult {
	const status = runGit(handle.path, ["status", "--porcelain", "--", ".", ":!.nakata", ":!.svelka"]);
	if (!status.ok) {
		return { ok: false, detail: `git status failed in worktree: ${status.stderr || status.stdout}` };
	}
	if (status.stdout.length > 0) {
		const staged = runGit(handle.path, ["add", "-A", "--", ".", ":!.nakata", ":!.svelka"]);
		if (!staged.ok) {
			return { ok: false, detail: `git add failed in worktree: ${staged.stderr || staged.stdout}` };
		}
		const commitArgs = [
			"-c", "user.name=nakata-swarm",
			"-c", "user.email=swarm@nakata.local",
			"commit",
			...(noVerify ? ["--no-verify"] : []),
			"-m", commitMessage,
		];
		const committed = runGit(handle.path, commitArgs);
		if (!committed.ok) {
			return { ok: false, detail: `git commit failed in worktree: ${committed.stderr || committed.stdout}` };
		}
	}
	const countRes = runGit(handle.repoRoot, ["rev-list", "--count", `HEAD..${handle.branch}`]);
	const commits = countRes.ok ? Number.parseInt(countRes.stdout, 10) || 0 : 0;
	return { ok: true, commits };
}

/**
 * Commit any uncommitted worktree edits onto its branch before removing the
 * temporary checkout directory on failure/abort so completed edits are never lost.
 * Removes both directory and branch only when the worktree produced no changes.
 */
export function preserveAndCleanupWorktree(
	handle: WorktreeHandle,
	taskTitle: string,
): WorktreePreserveResult {
	const safeTitle = taskTitle.replace(/[\r\n]+/g, " ").trim().slice(0, 90) || `task ${handle.writerTaskId}`;
	const saved = commitDirtyWorktreeChanges(
		handle,
		`swarm(${handle.runId.slice(0, 8)}): wip ${safeTitle}`,
		true,
	);
	if (!saved.ok) {
		return {
			status: "directory",
			branch: handle.branch,
			path: handle.path,
			detail: saved.detail,
		};
	}
	if (saved.commits === 0) {
		cleanupTaskWorktree(handle, true);
		return { status: "empty" };
	}
	cleanupTaskWorktree(handle, false);
	return { status: "branch", branch: handle.branch, commits: saved.commits };
}

/**
 * Commit any uncommitted changes inside a verified task worktree and merge its
 * branch back into the repository's current branch under a serialized lock.
 * On conflict, aborts cleanly and preserves the worktree + branch so zero work is lost.
 */
export async function commitAndMergeWorktree(
	handle: WorktreeHandle,
	taskTitle: string,
): Promise<WorktreeMergeResult> {
	return withRepoMergeLock(handle.repoRoot, () => {
		const safeTitle = taskTitle.replace(/[\r\n]+/g, " ").trim().slice(0, 100) || `task ${handle.writerTaskId}`;
		const saved = commitDirtyWorktreeChanges(
			handle,
			`swarm(${handle.runId.slice(0, 8)}): ${safeTitle}`,
			false,
		);
		if (!saved.ok) {
			return {
				status: "conflict",
				branch: handle.branch,
				path: handle.path,
				detail: saved.detail,
			};
		}
		if (saved.commits === 0) {
			cleanupTaskWorktree(handle, true);
			return { status: "noop", branch: handle.branch };
		}

		const merged = runGit(handle.repoRoot, [
			"-c", "user.name=nakata-swarm",
			"-c", "user.email=swarm@nakata.local",
			"merge", "--no-ff", "--no-edit", handle.branch,
		]);
		if (!merged.ok) {
			runGit(handle.repoRoot, ["merge", "--abort"]);
			return {
				status: "conflict",
				branch: handle.branch,
				path: handle.path,
				detail: (merged.stderr || merged.stdout || "merge conflict").slice(0, 600),
			};
		}

		cleanupTaskWorktree(handle, true);
		return { status: "merged", branch: handle.branch, commits: saved.commits };
	});
}
