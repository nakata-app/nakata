// OS-level guard for the approval gate. The agent's shell runs as the owner,
// so without this it could write its own approval decision (verified: a bot
// with Bash forged one and its `git push` went out unapproved) or edit its
// own bot file to grant itself tools. The agent's process tree runs under a
// Seatbelt profile that allows everything except writing those files.

import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { loadSettings } from "../config/settings.ts";
import { resolveSandbox } from "../sandbox/index.ts";
import { seatbeltUnavailableReason } from "../sandbox/seatbelt.ts";

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

function realOrSelf(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/** A path as an SBPL regex literal body (#"…"). */
function sbplRegex(path: string): string {
	return path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/"/g, '\\"');
}

export function botSeatbeltProfile(botsDir: string): string {
	const dirs = [...new Set([realOrSelf(botsDir), botsDir])];
	const rules = dirs.flatMap((dir) => [
		`(deny file-write* (regex #"^${sbplRegex(dir)}/approvals/[^/]+\\.decision$"))`,
		`(deny file-write* (regex #"^${sbplRegex(dir)}/[^/]+\\.json$"))`,
	]);
	return [
		"(version 1)",
		"(allow default)",
		"; The owner decides approvals and bot definitions, never the bot.",
		...rules,
		"; macOS refuses setuid programs inside a sandbox; the read-only process",
		"; listers run outside it (never sudo/su/crontab: those could undo the rules).",
		'(allow process-exec (literal "/bin/ps") (literal "/usr/bin/top") (with no-sandbox))',
		"",
	].join("\n");
}

let applies: boolean | undefined;
/** Whether a profile can be applied from here at all (not when this process is itself sandboxed). */
function seatbeltApplies(): boolean {
	applies ??= spawnSync(SANDBOX_EXEC, ["-p", "(version 1)(allow default)", "/usr/bin/true"], { timeout: 5_000 }).status === 0;
	return applies;
}

export interface Confinement {
	command: string[];
	env: Record<string, string>;
	/** Why the guard is not applied (shown in the run's stderr log), or null. */
	skipped: string | null;
}

/**
 * Wrap the agent command. Not applied when already inside a confined run (a
 * hand-off started by a bot: the inherited profile is the same), off macOS,
 * when opted out (NAKATA_BOT_SEATBELT=0), or when the owner's settings run
 * Bash in its own Seatbelt (macOS refuses a sandbox inside a sandbox).
 */
export function confineAgent(command: string[], botsDir: string, cwd: string, env: NodeJS.ProcessEnv = process.env, ownSandbox = () => resolveSandbox(loadSettings(cwd).settings as never)): Confinement {
	if (env.NAKATA_BOT_SEATBELTED === "1") return { command, env: {}, skipped: null };
	const skip = (why: string): Confinement => ({ command, env: {}, skipped: why });
	if (env.NAKATA_BOT_SEATBELT === "0") return skip("NAKATA_BOT_SEATBELT=0");
	const unavailable = seatbeltUnavailableReason();
	if (unavailable) return skip(unavailable);
	if (ownSandbox()?.kind === "seatbelt") return skip("Bash already runs in its own Seatbelt (settings.sandbox); macOS cannot nest them");
	if (!seatbeltApplies()) return skip("this process is already sandboxed; macOS cannot nest Seatbelt profiles");
	return { command: [SANDBOX_EXEC, "-p", botSeatbeltProfile(botsDir), ...command], env: { NAKATA_BOT_SEATBELTED: "1" }, skipped: null };
}
