// Runs a single `command` hook: spawn a shell, pipe the JSON event payload to
// stdin, capture stdout/stderr, enforce a timeout, and parse the result.
//
// Control protocol:
//   exit 0          → success. stdout may be a JSON object (parsed) or free text.
//   exit 2          → BLOCKING error. stderr is the block reason fed back.
//   other non-zero  → non-blocking error. stderr surfaced to the user only.
//   stdout JSON     → parsed into HookJsonOutput when it is a JSON object.
//
// Robustness (review-hardened):
//   - spawn `detached` so the hook is its own process group; on timeout/abort we
//     SIGKILL the whole group (process.kill(-pid)) so backgrounded grandchildren
//     do not leak. Falls back to child.kill on Windows / missing pid.
//   - cap stdout/stderr at MAX_OUTPUT_BYTES so a runaway hook can't OOM the agent.
//   - decode with StringDecoder so a multi-byte UTF-8 char split across two data
//     chunks is not corrupted.
//   - a mid-run abort is reported distinctly (aborted:true), not as a clean exit.

import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { boundedHookTimeout } from "./config.ts";
import type { HookCommand, HookJsonOutput } from "./types.ts";

export interface RunHookResult {
	/** Process exit code, or null if it never exited cleanly (signal/spawn error). */
	exitCode: number | null;
	timedOut: boolean;
	/** True if the outer AbortSignal killed this hook mid-run. */
	aborted: boolean;
	/** True if output hit the byte cap and was truncated (structured output is then untrusted). */
	truncated: boolean;
	stdout: string;
	stderr: string;
	/** Parsed JSON object from stdout, if stdout started with `{`, parsed, and not truncated. */
	json?: HookJsonOutput;
	/** Spawn-level error (command not found, etc.). */
	spawnError?: string;
}

const DEFAULT_TIMEOUT_MS = 60_000;
// Cap captured output so a runaway hook (e.g. an accidental `cat bigfile` or a
// `yes` loop) can never OOM the agent. Applied to stdout and stderr separately.
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024; // 10 MB

/** Collect at most the configured byte budget before passing chunks to the decoder. */
function captureOutput(onOverflow: () => void) {
	const decoder = new StringDecoder("utf8");
	let remaining = MAX_OUTPUT_BYTES;
	let text = "";
	let truncated = false;

	return {
		write(chunk: Buffer): void {
			if (truncated) return;
			const kept = chunk.subarray(0, remaining);
			remaining -= kept.length;
			text += decoder.write(kept);
			if (kept.length < chunk.length) {
				truncated = true;
				onOverflow();
			}
		},
		read(): string {
			// Discard a partial code point at the byte boundary on truncation.
			return truncated ? text : text + decoder.end();
		},
	};
}

function failedBeforeSpawn(spawnError: string, aborted = false): RunHookResult {
	return {
		exitCode: null,
		timedOut: false,
		aborted,
		truncated: false,
		stdout: "",
		stderr: "",
		spawnError,
	};
}

/**
 * Execute one hook command. Never rejects: every failure mode resolves to a
 * RunHookResult so the manager can fold it into the outcome deterministically.
 */
export function runHookCommand(
	hook: HookCommand,
	/** The event payload; serialized to JSON and piped to the hook's stdin. */
	input: Record<string, unknown>,
	opts: { cwd: string; env: Record<string, string>; signal?: AbortSignal },
): Promise<RunHookResult> {
	return new Promise<RunHookResult>((resolve) => {
		if (opts.signal?.aborted) {
			resolve(failedBeforeSpawn("aborted before spawn", true));
			return;
		}

		let serialized: string;
		try {
			const json = JSON.stringify(input);
			if (json === undefined)
				throw new Error("JSON serialization produced no value");
			serialized = json;
		} catch {
			resolve(failedBeforeSpawn("hook input is not JSON serializable"));
			return;
		}

		// Serialization can invoke user-defined toJSON methods.
		if (opts.signal?.aborted) {
			resolve(failedBeforeSpawn("aborted before spawn", true));
			return;
		}
		if (hook.command.includes("\0")) {
			resolve(failedBeforeSpawn("hook command contains a NUL byte"));
			return;
		}

		const timeoutMs = Math.ceil(
			boundedHookTimeout(hook.timeout) ?? DEFAULT_TIMEOUT_MS,
		);
		let settled = false;
		let timer: ReturnType<typeof setTimeout>;
		let aborted = false;
		let timedOut = false;
		let truncated = false;

		const finish = (r: RunHookResult) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			opts.signal?.removeEventListener("abort", onAbort);
			resolve(r);
		};

		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(hook.command, {
				shell: true,
				cwd: opts.cwd,
				env: { ...opts.env },
				stdio: ["pipe", "pipe", "pipe"],
				// Own process group so we can SIGKILL the whole tree on timeout/abort.
				detached: true,
			});
		} catch (err) {
			resolve(
				failedBeforeSpawn(err instanceof Error ? err.message : String(err)),
			);
			return;
		}

		// A negative PID signals the detached child and its process group.
		const killTree = () => {
			const pid = child.pid;
			try {
				if (typeof pid === "number") process.kill(-pid, "SIGKILL");
				else child.kill("SIGKILL");
			} catch {
				try {
					child.kill("SIGKILL");
				} catch {
					/* already dead */
				}
			}
		};

		const onOverflow = () => {
			if (truncated) return;
			truncated = true;
			killTree();
		};
		const out = captureOutput(onOverflow);
		const err = captureOutput(onOverflow);

		const onAbort = () => {
			aborted = true;
			killTree();
		};
		opts.signal?.addEventListener("abort", onAbort, { once: true });

		timer = setTimeout(() => {
			timedOut = true;
			killTree();
		}, timeoutMs);

		child.stdout?.on("data", out.write);
		child.stderr?.on("data", err.write);

		child.on("error", (error: Error) => {
			if (settled) return;
			finish({
				exitCode: null,
				timedOut,
				aborted,
				truncated,
				stdout: out.read(),
				stderr: err.read(),
				spawnError: error.message,
			});
		});

		child.on("close", (code: number | null) => {
			if (settled) return;
			const stdout = out.read();
			finish({
				exitCode: code,
				timedOut,
				aborted,
				truncated,
				stdout,
				stderr: err.read(),
				json:
					truncated || timedOut || aborted
						? undefined
						: parseJsonStdout(stdout),
			});
		});

		// A hook may exit without reading stdin, which causes EPIPE.
		child.stdin?.on("error", () => {});
		try {
			child.stdin?.end(serialized);
		} catch {
			// The child may have closed stdin already.
		}
	});
}

function parseJsonStdout(stdout: string): HookJsonOutput | undefined {
	const trimmed = stdout.trim();
	if (!trimmed.startsWith("{")) return undefined;
	try {
		const parsed = JSON.parse(trimmed);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as HookJsonOutput;
		}
	} catch {
		// Not JSON, treat as free text (no structured control).
	}
	return undefined;
}
