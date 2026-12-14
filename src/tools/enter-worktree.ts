// Svelka EnterWorktree tool: add a git worktree for a branch without passing
// user input through a shell or allowing git-option smuggling.
import { execFile } from "node:child_process";
import { basename } from "node:path";
import { promisify } from "node:util";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";

const execFileAsync = promisify(execFile);
const EXEC_TIMEOUT_MS = 30_000;
const MAX_BRANCH_CHARS = 255;
const MAX_PATH_CHARS = 4096;

async function runGit(
	args: string[],
	cwd: string,
	signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string; ok: boolean }> {
	try {
		const { stdout } = await execFileAsync("git", args, {
			cwd,
			timeout: EXEC_TIMEOUT_MS,
			encoding: "utf8",
			signal,
		});
		return { stdout: stdout.trim(), stderr: "", ok: true };
	} catch (error: unknown) {
		const err = error as {
			stdout?: Buffer | string;
			stderr?: Buffer | string;
			code?: number | string;
			signal?: string;
		};
		const stderr = String(err.stderr ?? "").trim();
		const stdout = String(err.stdout ?? "").trim();
		const suffix =
			err.signal === "SIGTERM"
				? ` (timed out after ${EXEC_TIMEOUT_MS / 1000}s)`
				: err.code !== undefined
					? ` (exit code ${err.code})`
					: "";
		return {
			stdout,
			stderr: stderr ? `${stderr}${suffix}` : suffix.trim(),
			ok: false,
		};
	}
}

function defaultWorktreePath(repoRoot: string, branch: string): string {
	const repoBase = basename(repoRoot);
	const safeBranch = branch.replace(/[/\\:]/g, "-");
	return `${repoRoot}/../${repoBase}-${safeBranch}`;
}

async function validBranch(branch: string, cwd: string, signal?: AbortSignal): Promise<boolean> {
	if (!branch || branch.length > MAX_BRANCH_CHARS || branch.startsWith("-")) {
		return false;
	}
	return (await runGit(["check-ref-format", "--branch", branch], cwd, signal)).ok;
}

function validWorktreePath(path: string): boolean {
	return (
		path.length > 0 &&
		path.length <= MAX_PATH_CHARS &&
		!path.startsWith("-") &&
		!/[\r\n\0]/.test(path)
	);
}

export const enterWorktreeTool: Tool = {
	name: "EnterWorktree",
	description:
		"Add a git worktree for the given branch, creating the local branch when needed. " +
		"The current session cwd is unchanged.",
	inputSchema: {
		type: "object",
		properties: {
			branch: { type: "string", description: "Valid local git branch name." },
			path: { type: "string", description: "Optional worktree directory." },
		},
		required: ["branch"],
		additionalProperties: false,
	},
	readOnly: false,
	async execute(
		input: Record<string, unknown>,
		ctx: ToolContext,
	): Promise<ToolResultData> {
		const branch = typeof input.branch === "string" ? input.branch.trim() : "";
		const rawPath =
			typeof input.path === "string" && input.path.trim()
				? input.path.trim()
				: undefined;

		const revParseResult = await runGit(["rev-parse", "--show-toplevel"], ctx.cwd, ctx.signal);
		if (!revParseResult.ok) {
			return {
				content: `Not inside a git repository (cwd: ${ctx.cwd}). ${revParseResult.stderr}`.trim(),
				isError: true,
			};
		}
		if (!(await validBranch(branch, ctx.cwd, ctx.signal))) {
			return { content: `Invalid git branch name: ${branch || "(empty)"}`, isError: true };
		}
		const repoRoot = revParseResult.stdout;
		const worktreePath = rawPath ?? defaultWorktreePath(repoRoot, branch);
		if (!validWorktreePath(worktreePath)) {
			return { content: "Invalid worktree path", isError: true };
		}

		const branchListResult = await runGit(["branch", "--list", "--", branch], ctx.cwd, ctx.signal);
		const branchExists =
			branchListResult.ok && branchListResult.stdout.trim().length > 0;
		const addArgs = branchExists
			? ["worktree", "add", "--", worktreePath, branch]
			: ["worktree", "add", "-b", branch, "--", worktreePath];
		const addResult = await runGit(addArgs, ctx.cwd, ctx.signal);
		if (!addResult.ok) {
			return {
				content: `git worktree add failed: ${addResult.stderr || addResult.stdout || "(no output)"}`,
				isError: true,
			};
		}
		return {
			content:
				`Worktree created.\n  branch: ${branch}${branchExists ? "" : " (newly created)"}\n` +
				`  path: ${worktreePath}${addResult.stdout ? `\n  git: ${addResult.stdout}` : ""}`,
		};
	},
};
