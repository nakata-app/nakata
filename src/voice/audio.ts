// Audio capture + playback via configurable shell commands. The command-template
// substitution is pure + testable; the actual recorder/player binaries are
// platform-specific (e.g. afplay on macOS) and run only when invoked.

import { spawn } from "node:child_process";
import type { VoiceConfig } from "./config.ts";

/**
 * Turn a command TEMPLATE into argv. The template is tokenised on whitespace
 * FIRST, then the placeholder is substituted WITHIN each token, so a file path
 * containing spaces stays a single argv element (the template is the trusted,
 * space-separated config; only the substituted path may contain spaces).
 */
export function buildCommand(
	template: string,
	placeholder: "{out}" | "{in}",
	path: string,
): string[] {
	return template
		.split(/\s+/)
		.filter(Boolean)
		.map((tok) => tok.split(placeholder).join(path));
}

function run(argv: string[], signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		const [cmd, ...args] = argv;
		if (!cmd) {
			reject(new Error("empty command"));
			return;
		}
		const child = spawn(cmd, args, { stdio: "ignore", signal });
		child.on("error", reject);
		child.on("exit", (code) =>
			code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}`)),
		);
	});
}

export async function recordTo(
	path: string,
	config: VoiceConfig,
	signal?: AbortSignal,
): Promise<void> {
	if (!config.recordCmd.includes("{out}")) {
		throw new Error(
			"no recorder configured (set SVELKA_VOICE_RECORD_CMD containing {out})",
		);
	}
	await run(buildCommand(config.recordCmd, "{out}", path), signal);
}

export async function play(
	path: string,
	config: VoiceConfig,
	signal?: AbortSignal,
): Promise<void> {
	await run(buildCommand(config.playCmd, "{in}", path), signal);
}
