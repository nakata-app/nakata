// Svelka REPL tool, runs a short inline JS/TS/sh snippet and returns its output.
// Bun runs .ts directly, so TypeScript needs no separate compile step.
//
// Security:
//   • js/ts code is NEVER passed through a shell. It is written to a temp file
//     under <cwd>/.svelka/ and run with `bun run <file>`; the file is removed in
//     a finally block. This avoids shell-injection from the code body.
//   • sh code runs via execFile("sh", ["-c", code]) by explicit request of the
//     "sh" language; argv form keeps it out of an outer interpolated string.

import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";
import { resolveShellCommand } from "./shell.ts";

const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_LINES = 200;

function clampTimeout(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		return DEFAULT_TIMEOUT_MS;
	}
	return Math.min(Math.floor(value), MAX_TIMEOUT_MS);
}

function tailLines(s: string): string {
	const lines = s.split("\n");
	if (lines.length <= MAX_OUTPUT_LINES) return s;
	return (
		lines.slice(lines.length - MAX_OUTPUT_LINES).join("\n") +
		"\n...(truncated)"
	);
}

export const replTool: Tool = {
	name: "REPL",
	description:
		"Execute a short inline code snippet and return its combined stdout/stderr. " +
		"language: 'js' (default), 'ts' (run directly via Bun), or 'sh' (the native " +
		"shell: PowerShell on Windows, Bash on macOS/Linux). Use this " +
		"for quick calculations, data shaping, or one-off checks. Output is capped " +
		"at the last 200 lines; the snippet is killed if it exceeds the timeout.",
	inputSchema: {
		type: "object",
		properties: {
			code: {
				type: "string",
				minLength: 1,
				description: "The code to run",
			},
			language: {
				type: "string",
				enum: ["js", "ts", "sh"],
				description: "Language of the snippet (default 'js')",
			},
			timeout: {
				type: "number",
				description: "Timeout in ms (default 5000, max 30000)",
			},
		},
		required: ["code"],
		additionalProperties: false,
	},
	readOnly: false,

	async execute(
		input: Record<string, unknown>,
		ctx: ToolContext,
	): Promise<ToolResultData> {
		const code = typeof input.code === "string" ? input.code : "";
		if (code.trim().length === 0) {
			return { content: "code is required and must be non-empty", isError: true };
		}

		const language =
			input.language === "ts" || input.language === "sh"
				? input.language
				: "js";
		const timeout = clampTimeout(input.timeout);
		const env = { ...process.env, ...ctx.env };

		let res: {
			stdout: string;
			stderr: string;
			status: number | null;
			signal: NodeJS.Signals | null;
			error?: Error & { code?: string | number; killed?: boolean };
		};
		let tmpFile: string | null = null;

		if (language === "sh") {
			const shell = resolveShellCommand(code);
			res = await runFile(
				shell.file,
				shell.args,
				ctx.cwd,
				env,
				timeout,
				ctx.signal,
			);
		} else {
			const ext = language === "ts" ? "ts" : "js";
			const dir = join(ctx.cwd, ".svelka");
			tmpFile = join(dir, `repl-${randomUUID()}.${ext}`);
			try {
				mkdirSync(dir, { recursive: true });
				writeFileSync(tmpFile, code, "utf8");
			} catch (err) {
				return {
					content: `Failed to stage snippet: ${err instanceof Error ? err.message : String(err)}`,
					isError: true,
				};
			}
			res = await runFile("bun", ["run", tmpFile], ctx.cwd, env, timeout, ctx.signal);
		}

		if (tmpFile) {
			try {
				rmSync(tmpFile, { force: true });
			} catch {
				// best effort cleanup; a leaked temp file is not fatal
			}
		}

		if (res.error?.code === "ETIMEDOUT" || (res.error?.killed && res.signal === "SIGTERM")) {
			return { content: `REPL timed out after ${timeout}ms`, isError: true };
		}
		if (res.signal === "SIGTERM") {
			return { content: `REPL timed out after ${timeout}ms`, isError: true };
		}
		if (res.error) {
			return { content: `REPL failed to run: ${res.error.message}`, isError: true };
		}

		const stdout = res.stdout ?? "";
		const stderr = res.stderr ?? "";
		const combined = (stdout + (stderr ? (stdout ? "\n" : "") + stderr : "")).replace(/\s+$/, "");
		const body = combined.length > 0 ? tailLines(combined) : "(no output)";

		if (res.status !== 0 && res.status !== null) {
			return { content: `Exit code ${res.status}\n${body}`, isError: true };
		}
		return { content: body };
	},
};

function runFile(
	command: string,
	args: string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
	timeout: number,
	signal?: AbortSignal,
): Promise<{
	stdout: string;
	stderr: string;
	status: number | null;
	signal: NodeJS.Signals | null;
	error?: Error & { code?: string | number; killed?: boolean };
}> {
	return new Promise((resolve) => {
		const child = spawn(command, args, {
			cwd,
			env,
			detached: process.platform !== "win32",
			windowsHide: true,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		let settled = false;
		let timedOut = false;

		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk: string) => {
			stderr += chunk;
		});

		const killGroup = (): void => {
			if (child.pid && process.platform !== "win32") {
				try {
					process.kill(-child.pid, "SIGTERM");
					return;
				} catch {
					/* process may already have exited */
				}
			}
			child.kill("SIGTERM");
		};
		const timer = setTimeout(() => {
			timedOut = true;
			killGroup();
		}, timeout);
		const onAbort = (): void => killGroup();
		signal?.addEventListener("abort", onAbort, { once: true });

		const finish = (
			status: number | null,
			exitSignal: NodeJS.Signals | null,
			error?: Error & { code?: string | number; killed?: boolean },
		): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			const timeoutError = timedOut
				? Object.assign(new Error("timed out"), {
						code: "ETIMEDOUT",
						killed: true,
					})
				: undefined;
			resolve({
				stdout,
				stderr,
				status,
				signal: exitSignal,
				...(timeoutError || error ? { error: timeoutError ?? error } : {}),
			});
		};

		child.once("error", (error) => finish(null, null, error));
		child.once("close", (code, exitSignal) =>
			finish(code, exitSignal),
		);
	});
}
