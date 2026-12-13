// Svelka ExitWorktree tool: unregister and remove a git worktree without
// allowing a user-supplied path to be reinterpreted as a git option.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";

const execFileAsync = promisify(execFile);
const EXEC_TIMEOUT_MS = 30_000;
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

function validPath(path: string): boolean {
	return (
		path.length > 0 &&
		path.length <= MAX_PATH_CHARS &&
		!path.startsWith("-") &&
		!/[\r\n\0]/.test(path)
	);
}

export const exitWorktreeTool: Tool = {
	name: "ExitWorktree",
	description:
		"Remove a registered git worktree without --force. Dirty worktrees are refused.",
	inputSchema: {
		type: "object",
		properties: {
			path: { type: "string", description: "Path to the registered worktree." },
		},
		required: ["path"],
		additionalProperties: false,
	},
	readOnly: false,
	async execute(
		input: Record<string, unknown>,
		ctx: ToolContext,
	): Promise<ToolResultData> {
		const rawPath = typeof input.path === "string" ? input.path.trim() : "";
		if (!validPath(rawPath)) {
			return { content: "Invalid worktree path", isError: true };
		}
		const revParseResult = await runGit(["rev-parse", "--show-toplevel"], ctx.cwd, ctx.signal);
		if (!revParseResult.ok) {
			return {
				content: `Not inside a git repository (cwd: ${ctx.cwd}). ${revParseResult.stderr}`.trim(),
				isError: true,
			};
		}
		const removeResult = await runGit(["worktree", "remove", "--", rawPath], ctx.cwd, ctx.signal);
		if (!removeResult.ok) {
			const detail = removeResult.stderr || removeResult.stdout || "(no output)";
			const dirty =
				detail.includes("contains modified or untracked files") ||
				detail.includes("is not empty") ||
				detail.includes("--force");
			return {
				content:
					`git worktree remove failed: ${detail}` +
					(dirty
						? "\nThe worktree is dirty; inspect it before intentionally using --force via Bash."
						: ""),
				isError: true,
			};
		}
		return {
			content: `Worktree removed.\n  path: ${rawPath}${removeResult.stdout ? `\n  git: ${removeResult.stdout}` : ""}`,
		};
	},
};
