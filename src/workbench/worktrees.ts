// Worktree engine for the terminal workbench worktree panel. Same injectable,
// no-shell contract as git-actions.ts: runGit(cwd, args) defaults to
// Bun.spawnSync and is overridable in tests. Lists `git worktree list
// --porcelain`, and adds/removes worktrees through argv (never a shell string).
//
// remove() refuses a DIRTY worktree by default (no --force): destroying
// uncommitted work must be an explicit, separate decision, never a stray key.

export interface WorktreeRunResult {
	stdout: string;
	stderr: string;
	exitCode: number;
}

export type RunGit = (cwd: string, args: string[]) => WorktreeRunResult;

export interface WorktreeDeps {
	runGit?: RunGit;
}

export interface Worktree {
	path: string;
	branch: string | null;
	head: string | null;
	/** True for the main working tree (the repo root), false for linked ones. */
	main: boolean;
	/** True when detached HEAD (no branch). */
	detached: boolean;
	/** True when locked (`git worktree lock`). */
	locked: boolean;
}

function defaultRunGit(cwd: string, args: string[]): WorktreeRunResult {
	const result = Bun.spawnSync({ cmd: ["git", ...args], cwd, stdout: "pipe", stderr: "pipe" });
	return {
		stdout: result.stdout.toString(),
		stderr: result.stderr.toString(),
		exitCode: result.exitCode ?? 1,
	};
}

/**
 * Parse `git worktree list --porcelain`. Records are blank-line separated; each
 * has `worktree <path>`, optional `HEAD <sha>`, `branch refs/heads/<name>` or
 * `detached`, and optional `bare` / `locked`. The FIRST record is the main tree.
 */
export function parseWorktrees(porcelain: string): Worktree[] {
	const out: Worktree[] = [];
	let current: Partial<Worktree> | null = null;
	const flush = () => {
		if (current?.path) {
			out.push({
				path: current.path,
				branch: current.branch ?? null,
				head: current.head ?? null,
				main: out.length === 0,
				detached: current.detached ?? false,
				locked: current.locked ?? false,
			});
		}
		current = null;
	};
	for (const raw of porcelain.split("\n")) {
		const line = raw.trimEnd();
		if (line === "") {
			flush();
			continue;
		}
		if (line.startsWith("worktree ")) {
			flush();
			current = { path: line.slice("worktree ".length) };
		} else if (line.startsWith("HEAD ")) {
			if (current) current.head = line.slice("HEAD ".length);
		} else if (line.startsWith("branch ")) {
			if (current) current.branch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
		} else if (line === "detached") {
			if (current) current.detached = true;
		} else if (line === "locked" || line.startsWith("locked ")) {
			if (current) current.locked = true;
		}
	}
	flush();
	return out;
}

/** All worktrees for the repo containing `cwd`. */
export function listWorktrees(cwd: string, deps: WorktreeDeps = {}): Worktree[] {
	const run = deps.runGit ?? defaultRunGit;
	const res = run(cwd, ["worktree", "list", "--porcelain"]);
	return parseWorktrees(res.stdout);
}

/**
 * Create a linked worktree at `<repoParent>/<name>` on a new branch `<name>`.
 * Returns the git result. The name is validated (no slashes/spaces/control) so
 * it can never traverse paths or inject flags.
 */
export function createWorktree(cwd: string, name: string, deps: WorktreeDeps = {}): WorktreeRunResult {
	const clean = name.trim();
	// Must start with an alphanumeric so it can never be read as a git flag
	// (e.g. "--force"), and may only contain safe filename characters after that
	// (no slashes → no path traversal, no spaces → no argv splitting surprises).
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(clean)) {
		throw new Error(`invalid worktree name: ${name}`);
	}
	const run = deps.runGit ?? defaultRunGit;
	// Sibling of the repo root: ../<name>. -b creates the branch.
	return run(cwd, ["worktree", "add", "-b", clean, `../${clean}`]);
}

/**
 * Remove a linked worktree by path. Refuses when the worktree is dirty unless
 * `force` is explicitly true. Never removes the main worktree.
 */
export function removeWorktree(
	cwd: string,
	target: Worktree,
	force = false,
	deps: WorktreeDeps = {},
): WorktreeRunResult {
	if (target.main) throw new Error("cannot remove the main worktree");
	const run = deps.runGit ?? defaultRunGit;
	const args = ["worktree", "remove", ...(force ? ["--force"] : []), target.path];
	return run(cwd, args);
}
