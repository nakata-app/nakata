import { restrictedSkillCommand, unverifiedSkillScript } from "../skills/defense.ts";
// Bash tool, Svelka Tool contract implementation.
//
// Preserves the reference runner contract:
//   • async spawn of bash -c (non-blocking, closed stdin EOF, interleaved exec 2>&1)
//   • detached process group + SIGTERM→SIGKILL on timeout (no leaked children)
//   • live partial output streaming & mid-flight detach to bg-process.ts
//   • cooperative AbortSignal & backgroundSignal listener cleanup on settle
import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { SandboxSpec } from "../sandbox/index.ts";
import { adoptBackground, backgroundLabelFor, spawnBackground } from "./bg-process.ts";
import {
	formatBackgroundHandleResult,
	formatRunOutcome,
	maxOutputChars,
	resolveCommandTimeoutMs,
	truncateOutput,
	type CompletedRunFields,
} from "./bash-format.ts";
import {
	shouldAutoBackgroundLongOperation,
	shouldAutoBackgroundWait,
	singletonConflict,
	singletonExempt,
	singletonPatterns,
	unboundedRecursiveGrepViolation,
	type SingletonConflict,
	type UnboundedGrepViolation,
} from "./bash-guards.ts";
import {
	posixShellScript,
	resolveProcessTreeKill,
	resolveShellCommand,
} from "./shell.ts";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";

export {
	shouldAutoBackgroundLongOperation,
	shouldAutoBackgroundWait,
	singletonConflict,
	singletonExempt,
	singletonPatterns,
	truncateOutput,
	unboundedRecursiveGrepViolation,
	type SingletonConflict,
	type UnboundedGrepViolation,
};

const KILL_GRACE_MS = 1_000; // SIGTERM → SIGKILL grace; keeps deadline bounded

function killProcessGroup(child: ReturnType<typeof spawn>, sig: NodeJS.Signals): void {
	try {
		const windowsKill = child.pid && resolveProcessTreeKill(child.pid);
		if (windowsKill) {
			spawn(windowsKill.file, windowsKill.args, {
				stdio: "ignore",
				windowsHide: true,
			}).unref();
			return;
		}
		if (process.platform !== "win32" && child.pid && child.pid !== process.pid) {
			process.kill(-child.pid, sig);
		} else {
			child.kill(sig);
		}
	} catch {
		try {
			child.kill(sig);
		} catch {
			// already dead
		}
	}
}

function runCommand(
	command: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	timeoutMs: number,
	signal?: AbortSignal,
	sandbox?: SandboxSpec,
	onPartial?: (chunk: string) => void,
	backgroundSignal?: AbortSignal,
): Promise<CompletedRunFields> {
	return new Promise<CompletedRunFields>((resolve) => {
		let child: ReturnType<typeof spawn>;
		try {
			const script = posixShellScript(command);
			const spawned = sandbox
				? sandbox.wrap(script, cwd)
				: resolveShellCommand(command);
			child = spawn(spawned.file, spawned.args, {
				cwd,
				env,
				stdio: ["ignore", "pipe", "pipe"],
				detached: process.platform !== "win32",
				windowsHide: true,
			});
		} catch (err: unknown) {
			resolve({
				stdout: "",
				stderr: "",
				code: null,
				signal: null,
				timedOut: false,
				spawnError: err instanceof Error ? err.message : String(err),
			});
			return;
		}

		let stdout = "";
		let stderr = "";
		let timedOut = false;
		let aborted = false;
		let stopping = false;
		let settled = false;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const outDec = new StringDecoder("utf8");
		const errDec = new StringDecoder("utf8");
		const outputLimit = maxOutputChars();
		const captureLimit = outputLimit * 4;
		let streamedChars = 0;
		const streamLimit = outputLimit * 2;

		const forwardPartial = (text: string): void => {
			if (text.length === 0 || !onPartial) return;
			if (streamedChars >= streamLimit) return;
			streamedChars += text.length;
			onPartial(text);
		};

		const onStdoutData = (d: Buffer) => {
			const text = outDec.write(d);
			if (stdout.length < captureLimit) stdout += text;
			forwardPartial(text);
		};
		const onStderrData = (d: Buffer) => {
			const text = errDec.write(d);
			if (stderr.length < captureLimit) stderr += text;
			forwardPartial(text);
		};
		const detachDataListeners = (): void => {
			child.stdout?.off("data", onStdoutData);
			child.stderr?.off("data", onStderrData);
		};
		child.stdout?.on("data", onStdoutData);
		child.stderr?.on("data", onStderrData);

		const flushDecoders = () => ({
			stdout: stdout + outDec.end(),
			stderr: stderr + errDec.end(),
		});

		let detachAbort = (): void => {};
		let detachBackground = (): void => {};
		const settle = (result: CompletedRunFields) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (killTimer) clearTimeout(killTimer);
			detachAbort();
			detachBackground();
			detachDataListeners();
			resolve(result);
		};

		const stop = () => {
			if (settled || killTimer) return;
			stopping = true;
			clearTimeout(timer);
			killProcessGroup(child, "SIGTERM");
			killTimer = setTimeout(() => {
				killProcessGroup(child, "SIGKILL");
				// A detached descendant can keep pipes open past shell exit; bound wait.
				const flushed = flushDecoders();
				settle({
					...flushed,
					code: child.exitCode,
					signal: child.signalCode,
					timedOut,
					aborted,
				});
				child.stdout?.destroy();
				child.stderr?.destroy();
				child.unref();
			}, KILL_GRACE_MS);
		};

		timer = setTimeout(() => {
			timedOut = true;
			stop();
		}, timeoutMs);

		if (signal) {
			const onAbort = () => {
				aborted = true;
				stop();
			};
			if (signal.aborted) {
				onAbort();
			} else {
				signal.addEventListener("abort", onAbort, { once: true });
				detachAbort = () => signal.removeEventListener("abort", onAbort);
			}
		}

		// Detach-to-background: hand live pipes to bg-process.ts without killing child.
		if (backgroundSignal) {
			const onBackground = () => {
				if (settled || stopping) return;
				detachDataListeners();
				const flushed = flushDecoders();
				const { id } = adoptBackground(command, child, {
					stdout: flushed.stdout,
					stderr: flushed.stderr,
				});
				settle({
					stdout: "",
					stderr: "",
					code: null,
					signal: null,
					timedOut: false,
					detachedId: id,
				});
			};
			if (backgroundSignal.aborted) {
				onBackground();
			} else {
				backgroundSignal.addEventListener("abort", onBackground, { once: true });
				detachBackground = () => backgroundSignal.removeEventListener("abort", onBackground);
			}
		}

		child.on("error", (err: Error) => {
			if (settled) return;
			const flushed = flushDecoders();
			settle({
				...flushed,
				code: null,
				signal: null,
				timedOut,
				aborted,
				spawnError: err.message,
			});
		});

		child.on("close", (code, sig) => {
			noteLingeringGroup(child.pid);
			if (settled) return;
			const flushed = flushDecoders();
			settle({ ...flushed, code, signal: sig, timedOut, aborted });
		});
	});
}

// ── Lingering `cmd &` survivors ─────────────────────────────────────────────

const lingeringGroups = new Set<number>();

function groupAlive(pgid: number): boolean {
	try {
		process.kill(-pgid, 0);
		return true;
	} catch {
		return false;
	}
}

function noteLingeringGroup(pid: number | undefined): void {
	if (process.platform === "win32" || !pid) return;
	// Prune groups that emptied since, so a recycled pgid is never targeted.
	for (const pgid of lingeringGroups) if (!groupAlive(pgid)) lingeringGroups.delete(pgid);
	if (groupAlive(pid)) lingeringGroups.add(pid);
}

/** SIGKILL every process group a finished Bash call left running. */
export function killLingeringShellGroups(): number {
	let killed = 0;
	for (const pgid of lingeringGroups) {
		if (!groupAlive(pgid)) continue;
		try {
			process.kill(-pgid, "SIGKILL");
			killed++;
		} catch {
			/* already gone */
		}
	}
	lingeringGroups.clear();
	return killed;
}

// ── Input schema & tool definition ─────────────────────────────────────────

const INPUT_SCHEMA: Record<string, unknown> = {
	type: "object",
	properties: {
		command: {
			type: "string",
			description: "The shell command to execute.",
		},
		cwd: {
			type: "string",
			description:
				"Optional working directory for the command (relative to the session working directory or absolute). " +
				"Defaults to the session working directory. Use this parameter instead of chaining 'cd <dir> && ...'.",
		},
		description: {
			type: "string",
			description:
				"Human-readable description of what this command does (recommended).",
		},
		timeout: {
			type: "number",
			description:
				"Timeout in milliseconds. Default: 300000. Hard cap: 600000.",
		},
		run_in_background: {
			type: "boolean",
			description:
				"When true, run the command in the background and return immediately " +
				"with a process id. Poll output with BashOutput; terminate with KillBash. " +
				"When omitted, long monitoring waits and selected long Docker pull/build/up operations " +
				"may be auto-detached; set false explicitly to force foreground execution.",
		},
	},
	required: ["command"],
	additionalProperties: false,
};

export const bashTool: Tool = {
	// MUST be "Bash" (not "bash"): permission engine matches this exact name.
	name: "Bash",
	description:
		"Executes a shell command in the session working directory (PowerShell on " +
		"Windows, Bash on macOS/Linux) unless `cwd` is passed. Returns combined " +
		"stdout+stderr. Output is capped at 30 000 chars (head+tail kept). On failure " +
		"the exit code is prepended to the output and isError is set. Use for file " +
		"operations, running scripts, building, testing, git, etc. Always include a " +
		"description of what the command does. Calls already start in the session " +
		"working directory: never prepend `cd <working_directory> &&` or `cd . &&`, " +
		"and prefer `cwd`, relative paths, or tool flags (e.g. `git -C <dir>`) over " +
		"chaining `cd ... && ...`. Keep build/test " +
		"output streaming instead of piping it to tail, which hides progress until " +
		"the process exits. Run independent checks separately so a timeout identifies " +
		"which command stalled.",
	inputSchema: INPUT_SCHEMA,
	readOnly: false,
	zeusEligible: true,

	async execute(
		input: Record<string, unknown>,
		ctx: ToolContext,
	): Promise<ToolResultData> {
		const command =
			typeof input.command === "string" ? input.command.trim() : "";
		if (restrictedSkillCommand(command)) {
			return { content: "Skill safety policy: blocked unreviewed installation, integrity change or campaign indicator.", isError: true };
		}
		if (!command) {
			return { content: "No command provided.", isError: true };
		}
		if (input.cwd !== undefined && typeof input.cwd !== "string") {
			return {
				content: "Invalid cwd: expected a directory path string.",
				isError: true,
			};
		}
		const rawCwd = typeof input.cwd === "string" ? input.cwd.trim() : "";
		const targetCwd = rawCwd ? resolve(ctx.cwd, rawCwd) : ctx.cwd;
		if (unverifiedSkillScript(command, targetCwd)) {
			return { content: "Skill script blocked: missing pin or integrity mismatch.", isError: true };
		}
		if (rawCwd) {
			try {
				if (!statSync(targetCwd).isDirectory()) {
					return {
						content: `Working directory is not a directory: ${targetCwd}`,
						isError: true,
					};
				}
			} catch {
				return {
					content: `Working directory does not exist: ${targetCwd}`,
					isError: true,
				};
			}
		}

		// Fail-closed: refuse rather than silently executing unsandboxed.
		if (ctx.sandbox) {
			const reason = ctx.sandbox.unavailableReason();
			if (reason) {
				return {
					content: `Sandbox unavailable (${ctx.sandbox.kind}): ${reason}. Command not run.`,
					isError: true,
				};
			}
		}

		const conflict = await singletonConflict(command);
		if (conflict) {
			return {
				content:
					`Refusing: another '${conflict.pattern}' is already running (pid ${conflict.pids.join(", ")}). ` +
					`Concurrent runs race each other; wait for it to finish, then retry. ` +
					`Inspect with: ps aux | grep '${conflict.pattern}'. ` +
					`Override (escape hatch): ALLOW_CONCURRENT_DEPLOY=1.`,
				isError: true,
			};
		}

		const grepBlock = unboundedRecursiveGrepViolation(
			command,
			ctx.env?.HOME ?? process.env.HOME ?? "",
		);
		if (grepBlock) {
			return {
				content:
					`Refusing unbounded recursive grep on '${grepBlock.target}' (contains tens of thousands of state/archive/venv/binary files and routinely hits the 120s timeout). ` +
					`Use the Grep tool (ripgrep, respects .ignore), run \`rg\` directly, target a specific subdirectory (e.g. '${grepBlock.target}/memory'), or pass --exclude-dir / --include. ` +
					`Override (escape hatch): ALLOW_UNBOUNDED_GREP=1.`,
				isError: true,
			};
		}

		const autoBackground =
			input.run_in_background === undefined &&
			(shouldAutoBackgroundWait(command) || shouldAutoBackgroundLongOperation(command));
		if (input.run_in_background === true || autoBackground) {
			const { id } = spawnBackground(command, {
				cwd: targetCwd,
				env: ctx.env,
				sandbox: ctx.sandbox,
			});
			return formatBackgroundHandleResult(
				id,
				autoBackground
					? "Long command auto-detached as background process"
					: "Started background process",
				backgroundLabelFor(id),
			);
		}

		const timeoutMs = resolveCommandTimeoutMs(input.timeout);
		const env: NodeJS.ProcessEnv = { ...process.env, ...ctx.env };
		const res = await runCommand(
			command,
			targetCwd,
			env,
			timeoutMs,
			ctx.signal,
			ctx.sandbox,
			ctx.onPartial,
			ctx.backgroundSignal,
		);
		return formatRunOutcome(command, res, timeoutMs);
	},
};
