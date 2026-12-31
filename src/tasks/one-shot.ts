// One-shot scheduler: run `svelka -p "<task>"` ONCE at a future time, then
// self-clean (the job removes its own plist after the run).
//
// macOS only (launchd). Linux `at` is not installed by default and cron has
// no one-shot form; we say so honestly instead of faking it.
//
// Design:
//   • Label: com.nakata.oneshot.<unix-seconds>-<rand>. The plist embeds the
//     fire time and task in ProgramArguments, so list() needs no sidecar file.
//   • The job runs: sh -c '<bin> -p <task> >> log 2>&1; rm -f <plist>;
//     launchctl remove <label>'. `launchctl remove` kills the shell as its
//     last act, which is safe because nothing runs after it.
//   • launchd StartCalendarInterval recurs yearly for a full month/day/hour/
//     minute spec; irrelevant here because the job deletes itself after the
//     first firing. If the Mac is asleep at fire time, launchd coalesces and
//     runs the job once on wake (cron would silently skip it).

import { readdirSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir, platform } from "node:os";
import { spawnSync } from "node:child_process";
import { invalidateScheduleSummaryCache } from "./schedule-summary.ts";

export const ONESHOT_PREFIX = "com.nakata.oneshot.";

const launchAgentsDir = () => join(homedir(), "Library", "LaunchAgents");

/**
 * Parse a /schedule time token into a fire Date.
 *   "30m" / "5h"  -> now + duration (minutes/hours)
 *   "HH:MM"       -> today at that time, or tomorrow if already past
 * Returns null if the token fits neither form.
 */
export function parseWhen(token: string, now: Date): Date | null {
	const rel = /^(\d+)([mh])$/.exec(token.trim());
	if (rel) {
		const n = parseInt(rel[1]!, 10);
		if (n <= 0) return null;
		const ms = rel[2] === "h" ? n * 3_600_000 : n * 60_000;
		return new Date(now.getTime() + ms);
	}
	const abs = /^(\d{1,2}):(\d{2})$/.exec(token.trim());
	if (abs) {
		const h = parseInt(abs[1]!, 10);
		const min = parseInt(abs[2]!, 10);
		if (h > 23 || min > 59) return null;
		const d = new Date(now);
		d.setHours(h, min, 0, 0);
		if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
		return d;
	}
	return null;
}

function escapeXml(s: string): string {
	return s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

export interface OneShotJob {
	label: string;
	plistPath: string;
	fireAt: Date;
	task: string;
}

function buildOneShotPlist(label: string, fireAt: Date, task: string, bin: string): string {
	const plistPath = join(launchAgentsDir(), `${label}.plist`);
	const log = join(homedir(), ".nakata", `oneshot-${label}.log`);
	// Single-quote for sh, escaping embedded single quotes the POSIX way.
	const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
	const script =
		`${shq(bin)} -p ${shq(task)} >> ${shq(log)} 2>&1; ` +
		`rm -f ${shq(plistPath)}; launchctl remove ${shq(label)}`;
	const cal = [
		["Month", fireAt.getMonth() + 1],
		["Day", fireAt.getDate()],
		["Hour", fireAt.getHours()],
		["Minute", fireAt.getMinutes()],
	] as const;
	const calXml = cal
		.map(([k, v]) => `\t\t<key>${k}</key>\n\t\t<integer>${v}</integer>`)
		.join("\n");
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${escapeXml(label)}</string>
	<key>ProgramArguments</key>
	<array>
		<string>/bin/sh</string>
		<string>-c</string>
		<string>${escapeXml(script)}</string>
	</array>
	<key>StartCalendarInterval</key>
	<dict>
${calXml}
	</dict>
	<key>RunAtLoad</key>
	<false/>
</dict>
</plist>
`;
}

/** Install a one-shot job. Returns the job descriptor or an error string. */
export function createOneShot(
	fireAt: Date,
	task: string,
	bin: string,
	now: Date,
): { ok: true; job: OneShotJob } | { ok: false; error: string } {
	if (platform() !== "darwin") {
		return { ok: false, error: "One-shot scheduling is macOS-only for now (launchd)." };
	}
	if (fireAt.getTime() <= now.getTime()) {
		return { ok: false, error: "Fire time is in the past." };
	}
	const label = `${ONESHOT_PREFIX}${Math.floor(fireAt.getTime() / 1000)}-${Math.floor(now.getTime() % 100000)}`;
	const plistPath = join(launchAgentsDir(), `${label}.plist`);
	try {
		mkdirSync(join(homedir(), ".svelka"), { recursive: true });
		mkdirSync(join(homedir(), ".nakata"), { recursive: true });
		mkdirSync(launchAgentsDir(), { recursive: true });
		writeFileSync(plistPath, buildOneShotPlist(label, fireAt, task, bin), "utf8");
	} catch (err) {
		return { ok: false, error: `write failed: ${err instanceof Error ? err.message : String(err)}` };
	}
	const load = spawnSync("launchctl", ["load", plistPath], { encoding: "utf8" });
	if (load.status !== 0) {
		try { rmSync(plistPath, { force: true }); } catch { /* best effort */ }
		return { ok: false, error: `launchctl load failed: ${load.stderr?.trim() || "unknown"}` };
	}
	invalidateScheduleSummaryCache();
	return { ok: true, job: { label, plistPath, fireAt, task } };
}

/** Parse an installed one-shot plist back into a job (null if unparseable). */
export function parseOneShotPlist(label: string, xml: string): OneShotJob | null {
	const plistPath = join(launchAgentsDir(), `${label}.plist`);
	const cal: Record<string, number> = {};
	const calBlock = /<key>StartCalendarInterval<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(xml)?.[1];
	if (!calBlock) return null;
	for (const m of calBlock.matchAll(/<key>(\w+)<\/key>\s*<integer>(\d+)<\/integer>/g)) {
		cal[m[1]!] = parseInt(m[2]!, 10);
	}
	if (cal.Month === undefined || cal.Day === undefined || cal.Hour === undefined || cal.Minute === undefined)
		return null;
	// Reconstruct the task from the sh -c script: the second single-quoted arg
	// (first is the binary path). Unescape the POSIX '\'' sequence.
	const script = /<string>\/bin\/sh<\/string>\s*<string>-c<\/string>\s*<string>([\s\S]*?)<\/string>/.exec(xml)?.[1];
	let task = "(unknown)";
	if (script) {
		// Undo the write path in reverse: XML entities first, then shell quoting.
		// The POSIX escape '\'' is swapped for a sentinel so a plain '...'
		// matcher can run, then swapped back to a literal quote.
		const decoded = script
			.replace(/&apos;/g, "'")
			.replace(/&quot;/g, '"')
			.replace(/&lt;/g, "<")
			.replace(/&gt;/g, ">")
			.replace(/&amp;/g, "&");
		const sentinel = decoded.replace(/'\\''/g, "\u0000");
		const qs = [...sentinel.matchAll(/'([^']*)'/g)];
		// Args in order: bin, task, log, plist, label. Task is the second.
		const raw = qs[1]?.[1];
		if (raw !== undefined) task = raw.replace(/\u0000/g, "'");
	}
	// Year is not stored; the nearest future (or just-past) occurrence is correct
	// because jobs self-delete after firing.
	const nowY = new Date().getFullYear();
	let fireAt = new Date(nowY, cal.Month! - 1, cal.Day!, cal.Hour!, cal.Minute!);
	if (fireAt.getTime() < Date.now() - 86_400_000) fireAt = new Date(nowY + 1, cal.Month! - 1, cal.Day!, cal.Hour!, cal.Minute!);
	return { label, plistPath, fireAt, task };
}

/** List one-shot jobs from a pre-read LaunchAgents directory listing (avoids duplicate readdirSync). */
export function listOneShotsFromFiles(
	files: readonly string[],
	dir: string = launchAgentsDir(),
): OneShotJob[] {
	if (platform() !== "darwin") return [];
	const jobs: OneShotJob[] = [];
	for (const f of files) {
		if (!f.startsWith(ONESHOT_PREFIX) || !f.endsWith(".plist")) continue;
		const label = f.slice(0, -".plist".length);
		try {
			const job = parseOneShotPlist(label, readFileSync(join(dir, f), "utf8"));
			if (job) jobs.push(job);
		} catch {
			/* skip unreadable */
		}
	}
	jobs.sort((a, b) => a.fireAt.getTime() - b.fireAt.getTime());
	return jobs;
}

/** Async variant of listOneShotsFromFiles for background SWR scans. */
export async function listOneShotsFromFilesAsync(
	files: readonly string[],
	dir: string = launchAgentsDir(),
): Promise<OneShotJob[]> {
	if (platform() !== "darwin") return [];
	const matching = files.filter((f) => f.startsWith(ONESHOT_PREFIX) && f.endsWith(".plist"));
	if (matching.length === 0) return [];
	const jobs = await Promise.all(
		matching.map(async (f) => {
			const label = f.slice(0, -".plist".length);
			try {
				const xml = await readFile(join(dir, f), "utf8");
				return parseOneShotPlist(label, xml);
			} catch {
				return null;
			}
		}),
	);
	const out = jobs.filter((job): job is OneShotJob => job !== null);
	out.sort((a, b) => a.fireAt.getTime() - b.fireAt.getTime());
	return out;
}

/** List installed one-shot jobs (macOS). */
export function listOneShots(): OneShotJob[] {
	if (platform() !== "darwin") return [];
	const dir = launchAgentsDir();
	let files: string[];
	try {
		files = readdirSync(dir);
	} catch {
		return [];
	}
	return listOneShotsFromFiles(files, dir);
}

/** Cancel a one-shot job by label. */
export function removeOneShot(label: string): { ok: boolean; error?: string } {
	if (!label.startsWith(ONESHOT_PREFIX)) return { ok: false, error: "not a one-shot label" };
	const plistPath = join(launchAgentsDir(), `${label}.plist`);
	spawnSync("launchctl", ["unload", plistPath], { encoding: "utf8" });
	try {
		rmSync(plistPath, { force: true });
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
	invalidateScheduleSummaryCache();
	return { ok: true };
}
