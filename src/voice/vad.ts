// VAD (Voice Activity Detection) recorder. Spawns the Python voice-vad.py
// script which opens the mic, waits for speech, records until silence, and
// writes a WAV file. Two-stage detection: speech confirmation (0.3s above
// threshold) then end detection (3.0s silence).
//
// Falls back to the configured recordCmd when sounddevice/numpy are not
// available (the Python script exits 1 with a message on stderr).

import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import type { VoiceConfig } from "./config.ts";
import { recordTo } from "./audio.ts";
import { VOICE_VAD_SCRIPT } from "./scripts.ts";

export interface VadResult {
	/** Path to the recorded WAV file, or null if no speech was detected. */
	path: string | null;
	/** "ok" | "silent" | "error" */
	status: "ok" | "silent" | "error";
	error?: string;
}

export interface VadOptions {
	/** RMS threshold (0-32767). Default 200. */
	threshold?: number;
	/** Silence seconds before auto-stop. Default 3.0. */
	silence?: number;
	/** Max recording seconds. Default 120. */
	maxDuration?: number;
}

const SCRIPT = VOICE_VAD_SCRIPT;

/**
 * Record from mic with VAD. Returns the WAV path on speech, null on silence.
 * Falls back to recordTo() when the Python VAD script is unavailable.
 */
export async function recordVad(
	config: VoiceConfig,
	opts: VadOptions = {},
	signal?: AbortSignal,
	stopSignal?: AbortSignal,
): Promise<VadResult> {
	const outPath = join(tmpdir(), `svelka-vad-${randomUUID()}.wav`);

	try {
		const result = await runVadScript(
			outPath,
			opts,
			signal,
			stopSignal,
			config.inputDevice,
		);
		if (result === "ok") return { path: outPath, status: "ok" };
		if (result === "silent") return { path: null, status: "silent" };
		// fallback: script not available
		return await fallbackRecord(config, outPath, signal);
	} catch (e) {
		if (e instanceof Error && e.name === "AbortError") throw e;
		// If the Python script fails (no sounddevice), fall back to recordCmd
		if (
			e instanceof Error &&
			(e.message.includes("No module named") ||
				e.message.includes("sounddevice"))
		) {
			return await fallbackRecord(config, outPath, signal);
		}
		return {
			path: null,
			status: "error",
			error: e instanceof Error ? e.message : String(e),
		};
	}
}

function runVadScript(
	outPath: string,
	opts: VadOptions,
	signal?: AbortSignal,
	stopSignal?: AbortSignal,
	inputDevice?: string,
): Promise<string> {
	return new Promise((resolve, reject) => {
		const args = ["-u", SCRIPT, "--out", outPath];
		if (opts.threshold !== undefined)
			args.push("--threshold", String(opts.threshold));
		if (opts.silence !== undefined)
			args.push("--silence", String(opts.silence));
		if (opts.maxDuration !== undefined)
			args.push("--max", String(opts.maxDuration));
		if (inputDevice) args.push("--device", inputDevice);

		const child = spawn("python3", args, {
			stdio: ["ignore", "pipe", "pipe"],
			signal,
		});
		const stop = () => {
			if (child.exitCode === null) child.kill("SIGUSR1");
		};
		stopSignal?.addEventListener("abort", stop, { once: true });

		let stdout = "";
		let stderr = "";

		child.stdout.on("data", (d: Buffer) => {
			stdout += d.toString();
		});
		child.stderr.on("data", (d: Buffer) => {
			stderr += d.toString();
		});

		child.on("error", reject);
		child.on("exit", (code) => {
			stopSignal?.removeEventListener("abort", stop);
			if (code === 0) {
				resolve(stdout.trim());
			} else {
				reject(new Error(stderr.trim() || `exit ${code}`));
			}
		});
	});
}

async function fallbackRecord(
	config: VoiceConfig,
	outPath: string,
	signal?: AbortSignal,
): Promise<VadResult> {
	try {
		await recordTo(outPath, config, signal);
		return { path: outPath, status: "ok" };
	} catch (e) {
		return {
			path: null,
			status: "error",
			error: e instanceof Error ? e.message : String(e),
		};
	}
}
