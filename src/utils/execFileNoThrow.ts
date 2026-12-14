// Shim for the ink fork. ink uses execFileNoThrow to run small external
// commands: a tmux capability query and the clipboard writers (pbcopy/wl-copy),
// where the text to copy is passed via options.input on stdin. This is a faithful
// node:child_process implementation: spawn, pipe `input` to stdin, capture output,
// never throw (errors come back as a nonzero code + error string).

import { spawn } from "node:child_process";

export interface ExecFileOptions {
	abortSignal?: AbortSignal;
	timeout?: number;
	preserveOutputOnError?: boolean;
	useCwd?: boolean;
	env?: NodeJS.ProcessEnv;
	shell?: boolean | string;
	stdin?: "ignore" | "inherit" | "pipe";
	input?: string;
}

export function execFileNoThrow(
	file: string,
	args: string[],
	options: ExecFileOptions = {},
): Promise<{ stdout: string; stderr: string; code: number; error?: string }> {
	return new Promise((resolve) => {
		let proc: ReturnType<typeof spawn>;
		try {
			proc = spawn(file, args, {
				env: options.env ?? process.env,
				signal: options.abortSignal,
				timeout: options.timeout,
				stdio: [
					options.input !== undefined ? "pipe" : (options.stdin ?? "ignore"),
					"pipe",
					"pipe",
				],
			});
		} catch (err) {
			resolve({ stdout: "", stderr: "", code: 1, error: err instanceof Error ? err.message : String(err) });
			return;
		}
		let stdout = "";
		let stderr = "";
		proc.stdout?.on("data", (d: Buffer) => { stdout += d.toString(); });
		proc.stderr?.on("data", (d: Buffer) => { stderr += d.toString(); });
		proc.on("error", (err: Error) => {
			resolve({ stdout, stderr, code: 1, error: err.message });
		});
		proc.on("close", (code: number | null) => {
			resolve({ stdout, stderr, code: code ?? 0 });
		});
		if (options.input !== undefined && proc.stdin) {
			proc.stdin.end(options.input);
		}
	});
}
