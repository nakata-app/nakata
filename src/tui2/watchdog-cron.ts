import { execFile, execFileSync } from "node:child_process";
import { existsSync, lstatSync, rmSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { nakataEnv } from "../compat/nakata-env.ts";
import { atomicWriteFile } from "../utils/atomic-write.ts";

export const WATCHDOG_LABEL = "com.nakata.autonomous-watchdog";
export const LEGACY_WATCHDOG_LABEL = "com.svelka.autonomous-watchdog";

export function xmlEscape(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

function plistPath(label: string = WATCHDOG_LABEL): string {
	return join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
}

/** Replace the watchdog leaf atomically so a pre-created symlink cannot redirect
 * the autonomous-mode write into an unrelated file. */
export function writeWatchdogPlist(path: string, plist: string): void {
	atomicWriteFile(path, plist, { replaceSymlink: true });
}

type FileIdentity = { dev: number; ino: number };

/** Capture the plist leaf identity before an asynchronous launchctl unload.
 * Atomic replacement gives a freshly installed watchdog a different inode, so
 * delayed cleanup can distinguish the old plist from a new one at the same path. */
export function watchdogPlistIdentity(path: string): FileIdentity | null {
	try {
		const stat = lstatSync(path);
		return { dev: stat.dev, ino: stat.ino };
	} catch {
		return null;
	}
}

/** Delete only the exact plist leaf that was scheduled for unload. A rapid
 * stop→start cycle can atomically replace the path before launchctl's callback
 * runs; deleting by pathname alone would unlink the new watchdog. */
export function removeWatchdogPlistIfUnchanged(
	path: string,
	expected: FileIdentity | null,
): void {
	if (!expected) return;
	try {
		const current = lstatSync(path);
		if (current.dev !== expected.dev || current.ino !== expected.ino) return;
		rmSync(path, { force: true });
	} catch {
		/* ignore missing/replaced/unreadable plist */
	}
}

/** Install a launchd watchdog that re-fires the goal every 15m (macOS only). */
export function installWatchdogCron(prompt: string, cwd: string): void {
	if (platform() !== "darwin") return; // launchd is macOS-only
	try {
		const scriptEntry = process.argv[1];
		const runningAScript =
			typeof scriptEntry === "string" && /\.(ts|tsx|js|mjs|cjs)$/.test(scriptEntry);
		const configuredBin = nakataEnv("BIN");
		const program = configuredBin
			? [configuredBin]
			: runningAScript
				? [process.execPath, scriptEntry as string]
				: [process.execPath];
		const argv = [...program, "-p", prompt, "--auto", "--continue"];
		const argNodes = argv.map((a) => `    <string>${xmlEscape(a)}</string>`).join("\n");
		const plist =
			'<?xml version="1.0" encoding="UTF-8"?>\n' +
			'<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
			'<plist version="1.0"><dict>\n' +
			`  <key>Label</key><string>${WATCHDOG_LABEL}</string>\n` +
			"  <key>ProgramArguments</key><array>\n" +
			argNodes +
			"\n" +
			"  </array>\n" +
			"  <key>EnvironmentVariables</key><dict>\n" +
			"    <key>NAKATA_WATCHDOG</key><string>1</string>\n" +
			"  </dict>\n" +
			`  <key>WorkingDirectory</key><string>${xmlEscape(cwd)}</string>\n` +
			"  <key>StartInterval</key><integer>900</integer>\n" +
			"  <key>RunAtLoad</key><false/>\n" +
			"</dict></plist>\n";
		writeWatchdogPlist(plistPath(), plist);
		execFile("launchctl", ["load", "-w", plistPath()], (error, _stdout, stderr) => {
			if (error) {
				process.stderr.write(
					`[watchdog] launchctl load failed: ${String(stderr || "").trim() || error.message}\n`,
				);
			}
		});
	} catch {
		/* best-effort: the in-process loop is the primary driver */
	}
}

export function removeWatchdogCron(): void {
	if (platform() !== "darwin") return;
	for (const label of [WATCHDOG_LABEL, LEGACY_WATCHDOG_LABEL]) {
		try {
			const path = plistPath(label);
			const identity = watchdogPlistIdentity(path);
			execFile("launchctl", ["unload", path], () => {
				removeWatchdogPlistIfUnchanged(path, identity);
			});
		} catch {
			/* ignore */
		}
	}
}

/** Same cleanup as removeWatchdogCron, finished before returning. A process
 * that calls process.exit() right after removeWatchdogCron never runs the
 * unload callback, so the plist stays on disk and launchd reloads the
 * watchdog at the next login. */
export function removeWatchdogCronSync(): void {
	if (platform() !== "darwin") return;
	for (const label of [WATCHDOG_LABEL, LEGACY_WATCHDOG_LABEL]) {
		const path = plistPath(label);
		const identity = watchdogPlistIdentity(path);
		if (!identity) continue;
		try {
			execFileSync("launchctl", ["unload", path], { stdio: "ignore", timeout: 5_000 });
		} catch {
			/* like the async callback: remove the plist even if unload fails */
		}
		removeWatchdogPlistIfUnchanged(path, identity);
	}
}

export function watchdogPlistExists(): boolean {
	return existsSync(plistPath()) || existsSync(plistPath(LEGACY_WATCHDOG_LABEL));
}
