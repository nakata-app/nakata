import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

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
	// Symlink gitignored node_modules so JS/TS tests and typechecks run inside
	// the worktree without reinstalling dependencies or dirtying git status.
	const parentModules = join(repoRoot, "node_modules");
	const childModules = join(path, "node_modules");
	if (existsSync(parentModules) && !existsSync(childModules)) {
		const ignored = runGit(path, ["check-ignore", "-q", "node_modules"]);
		if (ignored.ok) {
			try {
				symlinkSync(parentModules, childModules, "dir");
			} catch {
				/* best-effort convenience link */
			}
		}
	}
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
		const status = runGit(handle.path, ["status", "--porcelain", "--", ".", ":!.nakata", ":!.svelka"]);
		if (!status.ok) {
			return {
				status: "conflict",
				branch: handle.branch,
				path: handle.path,
				detail: `git status failed in worktree: ${status.stderr || status.stdout}`,
			};
		}
		if (status.stdout.length > 0) {
			const staged = runGit(handle.path, ["add", "-A", "--", ".", ":!.nakata", ":!.svelka"]);
			if (!staged.ok) {
				return {
					status: "conflict",
					branch: handle.branch,
					path: handle.path,
					detail: `git add failed in worktree: ${staged.stderr || staged.stdout}`,
				};
			}
			const safeTitle = taskTitle.replace(/[\r\n]+/g, " ").trim().slice(0, 100) || `task ${handle.writerTaskId}`;
			const committed = runGit(handle.path, [
				"-c", "user.name=nakata-swarm",
				"-c", "user.email=swarm@nakata.local",
				"commit", "-m", `swarm(${handle.runId.slice(0, 8)}): ${safeTitle}`,
			]);
			if (!committed.ok) {
				return {
					status: "conflict",
					branch: handle.branch,
					path: handle.path,
					detail: `git commit failed in worktree: ${committed.stderr || committed.stdout}`,
				};
			}
		}

		const countRes = runGit(handle.repoRoot, ["rev-list", "--count", `HEAD..${handle.branch}`]);
		const commits = countRes.ok ? Number.parseInt(countRes.stdout, 10) || 0 : 0;
		if (commits === 0) {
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
		return { status: "merged", branch: handle.branch, commits };
	});
}
