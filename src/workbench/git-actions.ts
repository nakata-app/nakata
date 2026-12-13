// Whitelisted git command engine for the terminal workbench git panel.
// Pure and injectable like snapshot.ts's git() helper: every action goes
// through runGit(cwd, args) which defaults to Bun.spawnSync but is overridable
// in tests. NO shell, NO string interpolation — git receives an argv array, so
// a branch name or commit message can never inject a second command.
//
// The engine is READ + LOCAL-WRITE only. It intentionally cannot push, fetch,
// reset --hard, clean, or run arbitrary git: the allow-list below is the whole
// surface. Anything outside it throws before a process is spawned.

export interface GitRunResult {
	stdout: string;
	stderr: string;
	exitCode: number;
}

export type RunGit = (cwd: string, args: string[]) => GitRunResult;

export interface GitActionsDeps {
	runGit?: RunGit;
}

/** Subcommands this engine is allowed to run. A hard gate: the first argv token
 *  must be one of these or the call throws without spawning anything. */
const ALLOWED_SUBCOMMANDS = new Set([
	"status",
	"add",
	"restore",
	"commit",
	"diff",
	"log",
	"rev-parse",
]);

function defaultRunGit(cwd: string, args: string[]): GitRunResult {
	const result = Bun.spawnSync({ cmd: ["git", ...args], cwd, stdout: "pipe", stderr: "pipe" });
	return {
		stdout: result.stdout.toString(),
		stderr: result.stderr.toString(),
		exitCode: result.exitCode ?? 1,
	};
}

/** Run a whitelisted git command. Throws (before spawning) on any subcommand
 *  outside ALLOWED_SUBCOMMANDS. */
export function runAction(cwd: string, args: string[], deps: GitActionsDeps = {}): GitRunResult {
	const sub = args[0];
	if (!sub || !ALLOWED_SUBCOMMANDS.has(sub)) {
		throw new Error(`git subcommand not allowed: ${sub ?? "(none)"}`);
	}
	const run = deps.runGit ?? defaultRunGit;
	return run(cwd, args);
}
export interface GitStatusFile {
	path: string;
	/** Two-letter porcelain code, e.g. " M", "M ", "MM", "??". */
	code: string;
	staged: boolean;
	unstaged: boolean;
}

export interface GitStatus {
	branch: string | null;
	ahead: number;
	behind: number;
	files: GitStatusFile[];
	/** True when there is nothing to stage or commit. */
	clean: boolean;
}

/**
 * Parse `git status --porcelain=v1 --branch` output into a structured model.
 * The branch header line (`## main...origin/main [ahead 1, behind 2]`) is read
 * for branch + ahead/behind; each subsequent line is a file with its XY code.
 */
export function parseStatus(porcelain: string): GitStatus {
	let branch: string | null = null;
	let ahead = 0;
	let behind = 0;
	const files: GitStatusFile[] = [];
	for (const raw of porcelain.split("\n")) {
		if (!raw) continue;
		if (raw.startsWith("## ")) {
			const header = raw.slice(3);
			branch = header.split(/\.{3}| /)[0] ?? null;
			const aheadMatch = header.match(/ahead (\d+)/);
			const behindMatch = header.match(/behind (\d+)/);
			if (aheadMatch) ahead = Number(aheadMatch[1]);
			if (behindMatch) behind = Number(behindMatch[1]);
			continue;
		}
		// XY<space>path  (rename shows "R  old -> new"; keep the new path)
		const code = raw.slice(0, 2);
		let path = raw.slice(3);
		const arrow = path.indexOf(" -> ");
		if (arrow !== -1) path = path.slice(arrow + 4);
		const x = code[0] ?? " ";
		const y = code[1] ?? " ";
		const untracked = code === "??";
		files.push({
			path,
			code,
			staged: !untracked && x !== " " && x !== "?",
			unstaged: untracked || (y !== " " && y !== "?"),
		});
	}
	return {
		branch,
		ahead,
		behind,
		files,
		clean: files.length === 0,
	};
}

// ── High-level actions ───────────────────────────────────────────────────────

/** Current working-tree status (branch + ahead/behind + files). */
export function status(cwd: string, deps: GitActionsDeps = {}): GitStatus {
	const res = runAction(cwd, ["status", "--porcelain=v1", "--branch"], deps);
	return parseStatus(res.stdout);
}

/** Stage one or more paths (`git add -- <paths>`). No paths is a no-op. */
export function stage(cwd: string, paths: string[], deps: GitActionsDeps = {}): GitRunResult {
	if (paths.length === 0) return { stdout: "", stderr: "", exitCode: 0 };
	return runAction(cwd, ["add", "--", ...paths], deps);
}

/** Unstage one or more paths (`git restore --staged -- <paths>`). */
export function unstage(cwd: string, paths: string[], deps: GitActionsDeps = {}): GitRunResult {
	if (paths.length === 0) return { stdout: "", stderr: "", exitCode: 0 };
	return runAction(cwd, ["restore", "--staged", "--", ...paths], deps);
}

/** Commit the staged index with `message`. Empty message throws (no spawn). */
export function commit(cwd: string, message: string, deps: GitActionsDeps = {}): GitRunResult {
	const msg = message.trim();
	if (!msg) throw new Error("commit message is required");
	return runAction(cwd, ["commit", "-m", msg], deps);
}

/** Unified diff for one file (staged when `staged`, else working tree). */
export function diff(cwd: string, path: string, staged = false, deps: GitActionsDeps = {}): string {
	const args = staged
		? ["diff", "--no-ext-diff", "--unified=3", "--cached", "--", path]
		: ["diff", "--no-ext-diff", "--unified=3", "--", path];
	return runAction(cwd, args, deps).stdout;
}
