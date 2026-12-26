import { existsSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import { isValidSessionId } from "../session/store.ts";
import { markCheckpoint } from "./checkpoint.ts";
import { nakataEnv } from "../compat/nakata-env.ts";
import { nakataStateHome } from "../compat/nakata-storage.ts";

const LABEL_PREFIX = "com.nakata.auto-resume.";
const LEGACY_LABEL_PREFIX = "com.svelka.auto-resume.";
const LAUNCHCTL_TIMEOUT_MS = 5_000;
const MAX_DELAY_SECONDS = 7 * 24 * 60 * 60;

function validSessionId(sessionId: string): boolean {
	return typeof sessionId === "string" && isValidSessionId(sessionId);
}

function assertSchedulerPathsSafe(sessionId: string): void {
	const launchAgents = join(homedir(), "Library", "LaunchAgents");
	const logDir = join(nakataStateHome(homedir()), "auto-resume");
	const plist = autoResumePlistPath(sessionId);
	for (const candidate of [launchAgents, logDir, plist]) {
		if (existsSync(candidate) && lstatSync(candidate).isSymbolicLink()) {
			throw new Error(`auto-resume scheduler refuses symlink: ${candidate}`);
		}
	}
}

/** Bind before preflight work: cancellation must clear the old job even if
 * compilation or compaction throws before the terminal-event handler runs. */
export function bindAutoResumeCancellation(
	signal: AbortSignal,
	cwd: string,
	sessionId: string,
	remove: typeof deleteAutoResume = deleteAutoResume,
): void {
	const stop = () => {
		const result = remove(sessionId);
		if (!result.ok) {
			process.stderr.write(`[auto-resume] cancellation cleanup failed: ${result.error}\n`);
		}
		try {
			markCheckpoint(cwd, sessionId, "stopped", {
				stopReason: { kind: "user_interrupt" },
			});
		} catch (error) {
			process.stderr.write(
				`[auto-resume] cancellation checkpoint failed: ${String(error)}\n`,
			);
		}
	};
	if (signal.aborted) stop();
	else signal.addEventListener("abort", stop, { once: true });
}

function escapeXml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

export function autoResumeLabel(sessionId: string): string {
	if (!validSessionId(sessionId)) throw new Error("invalid auto-resume session id");
	return `${LABEL_PREFIX}${sessionId}`;
}

export function autoResumePlistPath(sessionId: string): string {
	return join(
		homedir(),
		"Library",
		"LaunchAgents",
		`${autoResumeLabel(sessionId)}.plist`,
	);
}

export function buildAutoResumePlist(input: {
	sessionId: string;
	cwd: string;
	bin: string;
	delaySeconds: number;
	maxTurns?: number;
	maxMs?: number;
}): string {
	if (!validSessionId(input.sessionId)) throw new Error("invalid auto-resume session id");
	if (
		!Number.isSafeInteger(input.delaySeconds) ||
		input.delaySeconds < 1 ||
		input.delaySeconds > MAX_DELAY_SECONDS
	) {
		throw new Error("invalid auto-resume delay");
	}
	if (input.maxTurns !== undefined && (!Number.isSafeInteger(input.maxTurns) || input.maxTurns < 1)) {
		throw new Error("invalid auto-resume maxTurns");
	}
	if (input.maxMs !== undefined && (!Number.isSafeInteger(input.maxMs) || input.maxMs < 1)) {
		throw new Error("invalid auto-resume maxMs");
	}
	if (!input.bin || input.bin.length > 4096 || /[\r\n\0]/.test(input.bin)) {
		throw new Error("invalid auto-resume binary");
	}
	const args = [
		input.bin,
		"-p",
		"Continue the current auto-resume session. Read the checkpoint and keep working on the pending task.",
		"--resume",
		input.sessionId,
		"--auto",
		"--auto-resume",
		...(input.maxTurns ? ["--max-turns", String(input.maxTurns)] : []),
		...(input.maxMs
			? ["--max-time", String(Math.ceil(input.maxMs / 1000))]
			: []),
	];
	const argXml = args
		.map((arg) => `\t\t<string>${escapeXml(arg)}</string>`)
		.join("\n");
	const label = autoResumeLabel(input.sessionId);
	const logBase = join(
		nakataStateHome(homedir()),
		"auto-resume",
		input.sessionId,
	);
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>${escapeXml(label)}</string>
\t<key>ProgramArguments</key>
\t<array>
${argXml}
\t</array>
\t<key>WorkingDirectory</key>
\t<string>${escapeXml(input.cwd)}</string>
\t<key>StartInterval</key>
\t<integer>${input.delaySeconds}</integer>
\t<key>RunAtLoad</key>
\t<false/>
\t<key>StandardOutPath</key>
\t<string>${escapeXml(`${logBase}.log`)}</string>
\t<key>StandardErrorPath</key>
\t<string>${escapeXml(`${logBase}.err`)}</string>
</dict>
</plist>
`;
}

export function scheduleAutoResume(input: {
	sessionId: string;
	cwd: string;
	delaySeconds: number;
	maxTurns?: number;
	maxMs?: number;
	bin?: string;
}): { ok: boolean; path?: string; error?: string; unsupported?: boolean } {
	if (platform() !== "darwin") {
		return {
			ok: false,
			unsupported: true,
			error: "auto-resume scheduling currently supports macOS launchd only",
		};
	}
	if (!validSessionId(input.sessionId)) {
		return { ok: false, error: "invalid auto-resume session id" };
	}
	const bin = input.bin ?? nakataEnv("BIN") ?? process.execPath;
	let path: string;
	try {
		path = autoResumePlistPath(input.sessionId);
		assertSchedulerPathsSafe(input.sessionId);
		mkdirSync(join(homedir(), "Library", "LaunchAgents"), {
			recursive: true,
			mode: 0o700,
		});
		mkdirSync(join(nakataStateHome(homedir()), "auto-resume"), {
			recursive: true,
			mode: 0o700,
		});
		assertSchedulerPathsSafe(input.sessionId);
		atomicWriteFile(path, buildAutoResumePlist({ ...input, bin }));
		spawnSync("launchctl", ["unload", path], {
			encoding: "utf8",
			timeout: LAUNCHCTL_TIMEOUT_MS,
			maxBuffer: 64 * 1024,
		});
		const loaded = spawnSync("launchctl", ["load", path], {
			encoding: "utf8",
			timeout: LAUNCHCTL_TIMEOUT_MS,
			maxBuffer: 64 * 1024,
		});
		const listed = loaded.status === 0 && !loaded.error && !loaded.stderr?.trim()
			? spawnSync("launchctl", ["list", autoResumeLabel(input.sessionId)], {
				encoding: "utf8",
				timeout: LAUNCHCTL_TIMEOUT_MS,
				maxBuffer: 64 * 1024,
			})
			: null;
		if (loaded.status !== 0 || loaded.error || loaded.stderr?.trim() || listed?.status !== 0 || listed?.error) {
			const cleanup = deleteAutoResume(input.sessionId);
			const reason = loaded.stderr?.trim() || loaded.error?.message || listed?.stderr?.trim() || listed?.error?.message || "launchctl load verification failed";
			return {
				ok: false,
				path,
				error: `${reason.slice(0, 2_000)}${cleanup.ok ? "" : `; cleanup failed: ${cleanup.error}`}`,
			};
		}
		return { ok: true, path };
	} catch (error) {
		const cleanup = typeof path! === "string" ? deleteAutoResume(input.sessionId) : null;
		return {
			ok: false,
			path: typeof path! === "string" ? path! : undefined,
			error: `${error instanceof Error ? error.message : String(error)}${cleanup && !cleanup.ok ? `; cleanup failed: ${cleanup.error}` : ""}`,
		};
	}
}

export function deleteAutoResume(
	sessionId: string,
): { ok: boolean; path?: string; error?: string } {
	if (platform() !== "darwin") return { ok: true };
	if (!validSessionId(sessionId)) {
		return { ok: false, error: "invalid auto-resume session id" };
	}
	const path = autoResumePlistPath(sessionId);
	const legacyPath = join(homedir(), "Library", "LaunchAgents", `${LEGACY_LABEL_PREFIX}${sessionId}.plist`);
	try {
		assertSchedulerPathsSafe(sessionId);
		spawnSync("launchctl", ["unload", path], {
			encoding: "utf8",
			timeout: LAUNCHCTL_TIMEOUT_MS,
			maxBuffer: 64 * 1024,
		});
		if (existsSync(path)) unlinkSync(path);
		spawnSync("launchctl", ["unload", legacyPath], { encoding: "utf8", timeout: LAUNCHCTL_TIMEOUT_MS, maxBuffer: 64 * 1024 });
		if (existsSync(legacyPath)) unlinkSync(legacyPath);
		return { ok: true, path };
	} catch (error) {
		return {
			ok: false,
			path,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}
