/**
 * Shared child-process runner for the subtitle pipeline (yt-dlp, whisper,
 * ffmpeg). One battle-tested implementation instead of three copies:
 *
 * - Never throws on non-zero exit, callers classify stderr themselves.
 * - Spawns into its OWN process group and kills the whole group on timeout:
 *   these tools spawn their own children (yt-dlp → ffmpeg, whisper → torch
 *   workers) and killing only the parent leaves orphans pinning our pipes,
 *   so "close" would never fire. Found by a hung-process test, kept fixed.
 * - A force-finish fallback fires 1s after the kill in case an orphan still
 *   holds the pipes.
 *
 * Messages anglicized. The `[timeout]` marker is load-bearing, asr.classifyWhisperError
 * keys on it, so keep the two in sync.
 */

import { spawn } from "node:child_process";

export interface RunResult {
	stdout: string;
	stderr: string;
	code: number | null;
}

export interface RunOptions {
	/** Override the binary (tests point this at a stub). */
	bin?: string;
	timeoutMs?: number;
	onStatus?: (msg: string) => void;
}

export function runProcess(
	bin: string,
	args: string[],
	opts: { timeoutMs?: number } = {},
): Promise<RunResult> {
	return new Promise((resolve) => {
		let stdout = "";
		let stderr = "";
		let settled = false;
		const finish = (r: RunResult) => {
			if (!settled) {
				settled = true;
				resolve(r);
			}
		};
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(bin, args, {
				stdio: ["ignore", "pipe", "pipe"],
				detached: true,
			});
		} catch (e) {
			finish({ stdout: "", stderr: String(e), code: null });
			return;
		}
		let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
		const clearFallback = (): void => {
			if (fallbackTimer) {
				clearTimeout(fallbackTimer);
				fallbackTimer = null;
			}
		};
		const timer = setTimeout(() => {
			stderr += "\n[timeout] process exceeded time limit, killed";
			try {
				if (child.pid)
					process.kill(-child.pid, "SIGKILL"); // whole group
				else child.kill("SIGKILL");
			} catch {
				child.kill("SIGKILL");
			}
			fallbackTimer = setTimeout(() => finish({ stdout, stderr, code: null }), 1000);
		}, opts.timeoutMs ?? 600_000);
		child.stdout?.on("data", (d) => {
			stdout += String(d);
		});
		child.stderr?.on("data", (d) => {
			stderr += String(d);
		});
		child.on("error", (e) => {
			clearTimeout(timer);
			clearFallback();
			finish({ stdout, stderr: stderr + String(e), code: null });
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			clearFallback();
			finish({ stdout, stderr, code });
		});
	});
}
