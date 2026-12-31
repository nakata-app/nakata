// Unified schedule & cron catalog and live timing helpers for Nakata.
//
// Collects every scheduled-work source in one normalized shape so the footer
// badge, above-composer status strip, /cron inspector, /schedule list, and
// cron/schedule tools all agree on remaining duration, cadence, and prompt:
//   - in-session Schedule timers & 5-field crons (session-scheduler)
//   - active /loop runs & pending ScheduleWakeup delays (wakeup-store + loop mirror)
//   - persistent OS CronCreate jobs (launchd plists on macOS, crontab on Linux)
//   - one-shot /schedule launchd jobs (one-shot.ts)
//   - scheduled bot tasks (ScheduleTask / ~/.nakata/bots/task-*.json)
//
// Slow OS scans (LaunchAgents, crontab, launchctl, bots) are cached for 5s and
// invalidated whenever a tool or command mutates scheduled jobs; in-session
// state and remaining countdowns recompute in O(1) memory on every render frame.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { listBots, removeBot } from "../bots/bot.ts";
import { describeCron } from "../bots/cron.ts";
import {
	listOneShots,
	listOneShotsFromFiles,
	listOneShotsFromFilesAsync,
	removeOneShot,
} from "./one-shot.ts";
import {
	cancelSessionSchedule,
	formatLocalClock,
	listSessionSchedules,
	nextCronDate,
	parseCronExpression,
} from "./session-scheduler.ts";
import { clearWakeup, peekWakeup } from "./wakeup-store.ts";

export const CRON_PREFIX = "com.nakata.cron.";
export const LEGACY_CRON_PREFIX = "com.svelka.cron.";
const TASK_PREFIX = "task-";
const OS_SCAN_TTL_MS = 5_000;
export const IMMINENT_OS_SCHEDULE_MS = 3_600_000;

export type ScheduleSourceKind =
	| "session"
	| "loop"
	| "wakeup"
	| "cron"
	| "oneshot"
	| "task";

export interface ActiveLoopSnapshot {
	readonly prompt: string;
	readonly intervalMs: number | null;
	readonly nextFireAt: number | null;
	readonly startedAt: number;
	readonly iterations: number;
	readonly checkpoint: boolean;
	readonly autonomous: boolean;
}

export interface ScheduledItemSnapshot {
	readonly uid: string;
	readonly id: string;
	readonly source: ScheduleSourceKind;
	readonly title: string;
	readonly cadence: string;
	readonly cronExpression?: string;
	readonly nextFireAt: number | null;
	readonly remainingMs: number | null;
	readonly remainingText: string;
	readonly clockText?: string;
	readonly urgent: boolean;
	readonly prompt: string;
	readonly status: string;
	readonly fireCount?: number;
	readonly maxIterations?: number;
	readonly logPath?: string;
	readonly liveInSession: boolean;
}

interface CachedOsItem {
	uid: string;
	id: string;
	source: "cron" | "oneshot" | "task";
	title: string;
	cadence: string;
	cronExpression?: string;
	parsedCron?: ReturnType<typeof parseCronExpression> | null;
	nextFireAt: number | null;
	clockText?: string;
	prompt: string;
	status: string;
	logPath?: string;
}

let activeLoop: ActiveLoopSnapshot | null = null;
let loopStopCallback: (() => boolean) | null = null;
let cachedOsScan: { at: number; items: CachedOsItem[]; cronCount: number } | null = null;
let osScanGeneration = 0;
let osScanInFlight: Promise<void> | null = null;

interface MergedFrameCache {
	nowMs: number;
	osGeneration: number;
	osScanAt: number;
	allowSync: boolean;
	sessionKey: string;
	wakeupKey: string;
	loopRef: ActiveLoopSnapshot | null;
	items: ScheduledItemSnapshot[];
}

let mergedFrameCache: MergedFrameCache | null = null;

/** Decode XML entities written by CronCreate/buildPlist. */
export function unescapeXml(value: string): string {
	return value
		.replace(/&apos;/g, "'")
		.replace(/&quot;/g, '"')
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&amp;/g, "&");
}

/** Format a remaining duration for live countdowns (shows seconds under 1 hour). */
export function formatCountdown(ms: number): string {
	if (!Number.isFinite(ms)) return "scheduled";
	if (ms <= 0) return "due";
	const totalSec = Math.max(1, Math.ceil(ms / 1000));
	if (totalSec < 60) return `${totalSec}s`;
	if (totalSec < 3600) {
		const m = Math.floor(totalSec / 60);
		const s = totalSec % 60;
		return s === 0 ? `${m}m` : `${m}m ${String(s).padStart(2, "0")}s`;
	}
	if (totalSec < 86_400) {
		const h = Math.floor(totalSec / 3600);
		const m = Math.floor((totalSec % 3600) / 60);
		return m === 0 ? `${h}h` : `${h}h ${m}m`;
	}
	const d = Math.floor(totalSec / 86_400);
	const h = Math.floor((totalSec % 86_400) / 3600);
	return h === 0 ? `${d}d` : `${d}d ${h}h`;
}

/** Format a countdown phrase ("in 4m 12s", "due", or fallback) without "in due". */
export function formatInCountdown(remainingMs: number | null, remainingText: string): string {
	if (remainingMs === null) return remainingText;
	if (remainingMs <= 0 || remainingText === "due") return "due";
	return `in ${remainingText}`;
}
/** Format a concise single-line preview of a cron/schedule prompt. */
export function compactPromptText(prompt: string, maxChars = 60): string {
	const single = prompt.replace(/\s+/g, " ").trim();
	if (!single) return "(no prompt)";
	if (single.length <= maxChars) return single;
	if (maxChars <= 1) return "…";
	return `${single.slice(0, maxChars - 1).trimEnd()}…`;
}

/** Format a human-readable schedule cadence from a cron expression or duration. */
export function formatScheduleCadence(opts: {
	cronExpression?: string;
	durationSeconds?: number;
	intervalMs?: number | null;
	intervalSeconds?: number;
}): string {
	if (opts.cronExpression) {
		const trimmed = opts.cronExpression.trim();
		const human = describeCron(trimmed);
		return human !== trimmed ? `${human} (${trimmed})` : trimmed;
	}
	if (typeof opts.intervalSeconds === "number" && opts.intervalSeconds > 0) {
		if (opts.intervalSeconds % 3600 === 0) return `every ${opts.intervalSeconds / 3600}h`;
		if (opts.intervalSeconds % 60 === 0) return `every ${opts.intervalSeconds / 60}m`;
		return `every ${opts.intervalSeconds}s`;
	}
	if (typeof opts.intervalMs === "number" && opts.intervalMs > 0) {
		return `every ${formatCountdown(opts.intervalMs)}`;
	}
	if (typeof opts.durationSeconds === "number" && opts.durationSeconds > 0) {
		return `${formatCountdown(opts.durationSeconds * 1000)} timer`;
	}
	return "scheduled";
}

/** Format short cadence (without parenthesized raw cron) for compact badges/bars. */
export function shortScheduleCadence(opts: {
	cronExpression?: string;
	durationSeconds?: number;
	intervalMs?: number | null;
	intervalSeconds?: number;
	fallback?: string;
}): string {
	if (opts.cronExpression) {
		return describeCron(opts.cronExpression.trim());
	}
	if (typeof opts.intervalSeconds === "number" && opts.intervalSeconds > 0) {
		if (opts.intervalSeconds % 3600 === 0) return `every ${opts.intervalSeconds / 3600}h`;
		if (opts.intervalSeconds % 60 === 0) return `every ${opts.intervalSeconds / 60}m`;
		return `every ${opts.intervalSeconds}s`;
	}
	if (typeof opts.intervalMs === "number" && opts.intervalMs > 0) {
		return `every ${formatCountdown(opts.intervalMs)}`;
	}
	if (typeof opts.durationSeconds === "number" && opts.durationSeconds > 0) {
		return `${formatCountdown(opts.durationSeconds * 1000)} timer`;
	}
	return opts.fallback ?? "scheduled";
}

/** Mirror the live TUI /loop state so footer badges and /cron inspector see it. */
export function setActiveLoopSnapshot(
	snapshot: ActiveLoopSnapshot | null,
	onStop?: (() => boolean) | null,
): void {
	activeLoop = snapshot;
	if (onStop !== undefined) loopStopCallback = onStop;
	if (snapshot === null && onStop === undefined) {
		// keep stop callback registered so loop controller stays wired
	}
}

export function peekActiveLoop(): ActiveLoopSnapshot | null {
	return activeLoop;
}

/** Drop cached OS schedule/cron scans (call after create/delete/refresh). */
export function invalidateScheduleSummaryCache(): void {
	osScanGeneration++;
	cachedOsScan = null;
	mergedFrameCache = null;
}

/** Extract the first <integer> value for a plist key. */
function plistInt(xml: string, key: string): number | null {
	const re = new RegExp(`<key>${key}</key>\\s*<integer>(\\d+)</integer>`);
	const m = xml.match(re);
	return m ? Number.parseInt(m[1]!, 10) : null;
}

/** Extract a <string> value for a plist key inside EnvironmentVariables or root. */
export function plistEnvString(xml: string, key: string): string | null {
	const envBlock = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(xml)?.[1];
	const scope = envBlock ?? xml;
	const re = new RegExp(`<key>${key}</key>\\s*<string>([\\s\\S]*?)</string>`);
	const m = scope.match(re);
	return m ? unescapeXml(m[1]!).trim() : null;
}

/** Extract the decoded prompt passed after "-p" in a CronCreate launchd plist. */
export function extractPlistPrompt(xml: string): string | null {
	const argsBlock = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(xml)?.[1] ?? xml;
	const args = [...argsBlock.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) =>
		unescapeXml(m[1]!),
	);
	const pIdx = args.findIndex((a) => a === "-p");
	return pIdx >= 0 && pIdx + 1 < args.length ? args[pIdx + 1]! : null;
}

function extractPlistString(xml: string, key: string): string | null {
	const re = new RegExp(`<key>${key}</key>\\s*<string>([\\s\\S]*?)</string>`);
	const m = xml.match(re);
	return m ? unescapeXml(m[1]!) : null;
}

function parseCalendarDict(dictXml: string): Record<string, number> {
	const out: Record<string, number> = {};
	const re = /<key>(Month|Day|Weekday|Hour|Minute)<\/key>\s*<integer>(\d+)<\/integer>/g;
	for (const m of dictXml.matchAll(re)) {
		out[m[1]!] = Number.parseInt(m[2]!, 10);
	}
	return out;
}

function calendarDictToCronExpr(entry: Record<string, number>): string {
	const min = entry.Minute !== undefined ? String(entry.Minute) : "*";
	const hour = entry.Hour !== undefined ? String(entry.Hour) : "*";
	const day = entry.Day !== undefined ? String(entry.Day) : "*";
	const mon = entry.Month !== undefined ? String(entry.Month) : "*";
	const dow = entry.Weekday !== undefined ? String(entry.Weekday) : "*";
	return `${min} ${hour} ${day} ${mon} ${dow}`;
}

/**
 * Compute the next local wall-clock firing Date for a launchd cron plist.
 * Supports NAKATA_CRON_EXPR (exact), StartCalendarInterval (dict or array),
 * and StartInterval (anchored to plist/log mtime when available).
 */
export function nextPlistRunDate(
	xml: string,
	afterDate: Date = new Date(),
	anchorMs?: number,
): Date | null {
	const storedExpr = plistEnvString(xml, "NAKATA_CRON_EXPR");
	if (storedExpr) {
		const parsed = parseCronExpression(storedExpr);
		if (parsed) {
			const next = nextCronDate(parsed, afterDate);
			if (next) return next;
		}
	}

	const intervalSec = plistInt(xml, "StartInterval");
	if (intervalSec !== null && intervalSec > 0) {
		const stepMs = intervalSec * 1000;
		const nowMs = afterDate.getTime();
		if (anchorMs !== undefined && Number.isFinite(anchorMs) && anchorMs <= nowMs) {
			const elapsed = nowMs - anchorMs;
			const nextStep = Math.floor(elapsed / stepMs) + 1;
			return new Date(anchorMs + nextStep * stepMs);
		}
		return new Date(nowMs + stepMs);
	}

	const dicts: Record<string, number>[] = [];
	const arrayMatch = xml.match(
		/<key>StartCalendarInterval<\/key>\s*<array>([\s\S]*?)<\/array>/,
	);
	if (arrayMatch) {
		for (const m of arrayMatch[1]!.matchAll(/<dict>([\s\S]*?)<\/dict>/g)) {
			const parsed = parseCalendarDict(m[1]!);
			if (Object.keys(parsed).length > 0) dicts.push(parsed);
		}
	} else {
		const dictMatch = xml.match(
			/<key>StartCalendarInterval<\/key>\s*<dict>([\s\S]*?)<\/dict>/,
		);
		if (dictMatch) {
			const parsed = parseCalendarDict(dictMatch[1]!);
			if (Object.keys(parsed).length > 0) dicts.push(parsed);
		} else {
			const h = plistInt(xml, "Hour");
			const m = plistInt(xml, "Minute");
			const w = plistInt(xml, "Weekday");
			if (h !== null || m !== null || w !== null) {
				const fallback: Record<string, number> = {};
				if (h !== null) fallback.Hour = h;
				if (m !== null) fallback.Minute = m;
				if (w !== null) fallback.Weekday = w;
				dicts.push(fallback);
			}
		}
	}

	let earliest: Date | null = null;
	for (const d of dicts) {
		const parsed = parseCronExpression(calendarDictToCronExpr(d));
		if (!parsed) continue;
		const next = nextCronDate(parsed, afterDate);
		if (next && (!earliest || next.getTime() < earliest.getTime())) {
			earliest = next;
		}
	}
	return earliest;
}

function formatSingleCalendar(entry: Record<string, number>): string {
	const h = entry.Hour;
	const m = entry.Minute;
	const w = entry.Weekday;
	const d = entry.Day;
	const mon = entry.Month;
	if (h !== undefined && m !== undefined) {
		const hhmm = `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
		if (mon !== undefined && d !== undefined) return `${mon}/${d} at ${hhmm}`;
		if (d !== undefined) return `day ${d} at ${hhmm}`;
		if (w !== undefined) return `weekday ${w} at ${hhmm}`;
		return `daily at ${hhmm}`;
	}
	if (
		m !== undefined &&
		h === undefined &&
		w === undefined &&
		d === undefined &&
		mon === undefined
	) {
		return `hourly at :${String(m).padStart(2, "0")}`;
	}
	if (h !== undefined && m === undefined) {
		return `every min of hour ${String(h).padStart(2, "0")}`;
	}
	return Object.entries(entry)
		.map(([k, v]) => `${k}=${v}`)
		.join(" ") || "(schedule unparsed)";
}

/** Describe StartInterval / StartCalendarInterval from a launchd plist. */
export function describePlistScheduleSummary(xml: string): string {
	const intervalSec = plistInt(xml, "StartInterval");
	if (intervalSec !== null) {
		if (intervalSec % 3600 === 0) return `every ${intervalSec / 3600}h`;
		if (intervalSec % 60 === 0) return `every ${intervalSec / 60}m`;
		return `every ${intervalSec}s`;
	}
	const arrayMatch = xml.match(
		/<key>StartCalendarInterval<\/key>\s*<array>([\s\S]*?)<\/array>/,
	);
	if (arrayMatch) {
		const dicts = [...arrayMatch[1]!.matchAll(/<dict>([\s\S]*?)<\/dict>/g)].map((m) =>
			parseCalendarDict(m[1]!),
		);
		if (dicts.length === 0) return "(schedule unparsed)";
		if (
			dicts.length >= 2 &&
			dicts.every((d) => Object.keys(d).length === 1 && d.Minute !== undefined)
		) {
			const mins = dicts.map((d) => d.Minute!).sort((a, b) => a - b);
			const step = mins[1]! - mins[0]!;
			if (
				step > 0 &&
				mins.every((v, i) => v === mins[0]! + i * step) &&
				mins[0] === 0 &&
				60 % step === 0
			) {
				return `every ${step}m`;
			}
		}
		if (dicts.length <= 3) return dicts.map(formatSingleCalendar).join(", ");
		return `${formatSingleCalendar(dicts[0]!)} (+${dicts.length - 1} more slots)`;
	}
	const dictMatch = xml.match(
		/<key>StartCalendarInterval<\/key>\s*<dict>([\s\S]*?)<\/dict>/,
	);
	if (dictMatch) return formatSingleCalendar(parseCalendarDict(dictMatch[1]!));
	const h = plistInt(xml, "Hour");
	const m = plistInt(xml, "Minute");
	const w = plistInt(xml, "Weekday");
	if (h !== null && m !== null) {
		const hhmm = `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
		return w === null ? `daily at ${hhmm}` : `weekday ${w} at ${hhmm}`;
	}
	const expr = plistEnvString(xml, "NAKATA_CRON_EXPR");
	return expr ? describeCron(expr) : "(schedule unparsed)";
}

function formatLaunchctlStatus(pid: string, rawStatus: string): string {
	const status = Number.parseInt(rawStatus, 10);
	if (pid !== "-") {
		return Number.isFinite(status) && status !== 0
			? `loaded · running pid ${pid} · status ${status}`
			: `loaded · running pid ${pid}`;
	}
	if (!Number.isFinite(status)) return "loaded";
	if (status < 0) return `loaded · last signal ${Math.abs(status)}`;
	return `loaded · last exit ${status}`;
}

/** Build a label -> status lookup Map from `launchctl list` output in a single pass. */
function parseLaunchctlStatusMap(output: string): Map<string, string> {
	const map = new Map<string, string>();
	if (!output) return map;
	for (const line of output.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const parts = trimmed.split(/\t+/);
		if (parts.length < 3) continue;
		const label = parts[parts.length - 1]!;
		map.set(label, formatLaunchctlStatus(parts[0] ?? "-", parts[1] ?? ""));
	}
	return map;
}

function spawnTextAsync(command: string, args: string[], timeoutMs: number): Promise<string> {
	return new Promise((resolve) => {
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(command, args, { stdio: ["ignore", "pipe", "ignore"] });
		} catch {
			resolve("");
			return;
		}
		const chunks: Buffer[] = [];
		let settled = false;
		const finish = (text: string): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(text);
		};
		const timer = setTimeout(() => {
			try {
				child.kill("SIGKILL");
			} catch {
				// ignore
			}
			finish("");
		}, timeoutMs);
		(timer as unknown as { unref?: () => void }).unref?.();
		child.stdout?.on("data", (chunk: Buffer) => {
			chunks.push(chunk);
		});
		child.once("error", () => finish(""));
		child.once("close", (code) => {
			finish(code === 0 ? Buffer.concat(chunks).toString("utf8") : "");
		});
	});
}

function parseCrontabNakataLine(
	line: string,
	afterDate: Date,
	idx: number,
): CachedOsItem | null {
	const trimmed = line.trim();
	if (!trimmed || trimmed.startsWith("#")) return null;
	const parts = trimmed.split(/\s+/);
	if (parts.length < 6) return null;
	const expr = parts.slice(0, 5).join(" ");
	const cmd = parts.slice(5).join(" ");
	const logMatch = cmd.match(/(\.(?:nakata|svelka)\/cron-([A-Za-z0-9_.-]+)\.log)/);
	const id = logMatch?.[2] ?? `crontab-${idx + 1}`;
	const promptMatch = cmd.match(/-p\s+'((?:[^']|'"'"')*)'/);
	const prompt = promptMatch
		? promptMatch[1]!.replace(/'"'"'/g, "'")
		: cmd;
	const parsed = parseCronExpression(expr);
	const nextDate = parsed ? nextCronDate(parsed, afterDate) : null;
	const nextFireAt = nextDate ? nextDate.getTime() : null;
	return {
		uid: `cron:${id}`,
		id,
		source: "cron",
		title: id,
		cadence: describeCron(expr),
		cronExpression: expr,
		parsedCron: parsed,
		nextFireAt,
		clockText: nextFireAt !== null ? formatLocalClock(nextFireAt) : undefined,
		prompt,
		status: "crontab",
		logPath: logMatch ? join(homedir(), logMatch[1]!) : undefined,
	};
}

function isCronPlistFile(file: string): boolean {
	return (
		(file.startsWith(CRON_PREFIX) || file.startsWith(LEGACY_CRON_PREFIX)) &&
		file.endsWith(".plist")
	);
}

function buildCronItemFromXml(
	f: string,
	xml: string,
	anchorMs: number | undefined,
	nowDate: Date,
	statusMap: Map<string, string>,
): CachedOsItem {
	const fullLabel = f.slice(0, -".plist".length);
	const prefix = fullLabel.startsWith(CRON_PREFIX) ? CRON_PREFIX : LEGACY_CRON_PREFIX;
	const shortLabel = fullLabel.slice(prefix.length);
	const logPath = extractPlistString(xml, "StandardOutPath") ?? undefined;
	const storedExpr = plistEnvString(xml, "NAKATA_CRON_EXPR") ?? undefined;
	const parsedCron = storedExpr ? parseCronExpression(storedExpr) : null;
	const cadence = describePlistScheduleSummary(xml);
	const prompt = extractPlistPrompt(xml) ?? "(prompt unknown)";
	const nextDate = nextPlistRunDate(xml, nowDate, anchorMs);
	const nextFireAt = nextDate ? nextDate.getTime() : null;
	return {
		uid: `cron:${shortLabel}`,
		id: shortLabel,
		source: "cron",
		title: shortLabel,
		cadence,
		cronExpression: storedExpr,
		parsedCron,
		nextFireAt,
		clockText: nextFireAt !== null ? formatLocalClock(nextFireAt) : undefined,
		prompt,
		status: statusMap.get(fullLabel) ?? "not loaded",
		logPath,
	};
}

function collectBotTasks(nowMs: number, nowDate: Date, items: CachedOsItem[]): void {
	try {
		const bots = listBots().filter((b) => b.name.startsWith(TASK_PREFIX) && (b.schedule || b.at));
		for (const bot of bots) {
			const shortId = bot.name.slice(TASK_PREFIX.length);
			let nextFireAt: number | null = null;
			let cadence = "scheduled";
			let parsedCron: ReturnType<typeof parseCronExpression> | null = null;
			if (bot.at) {
				const ts = Date.parse(bot.at);
				// Skip historical one-shot tasks whose fire time already passed.
				if (!Number.isFinite(ts) || ts <= nowMs) continue;
				nextFireAt = ts;
				cadence = `once ${bot.at.slice(0, 16).replace("T", " ")}`;
			} else if (bot.schedule) {
				cadence = describeCron(bot.schedule);
				parsedCron = parseCronExpression(bot.schedule);
				const next = parsedCron ? nextCronDate(parsedCron, nowDate) : null;
				nextFireAt = next ? next.getTime() : null;
			}
			items.push({
				uid: `task:${shortId}`,
				id: shortId,
				source: "task",
				title: shortId,
				cadence,
				cronExpression: bot.schedule,
				parsedCron,
				nextFireAt,
				clockText: nextFireAt !== null ? formatLocalClock(nextFireAt) : undefined,
				prompt: bot.task ?? "(no instructions)",
				status: "scheduled task",
			});
		}
	} catch {
		// ignore bots read failure
	}
}

function sortCachedOsItems(items: CachedOsItem[]): void {
	items.sort((a, b) => {
		const aTime = a.nextFireAt ?? Number.POSITIVE_INFINITY;
		const bTime = b.nextFireAt ?? Number.POSITIVE_INFINITY;
		if (aTime !== bTime) return aTime - bTime;
		return a.title < b.title ? -1 : a.title > b.title ? 1 : 0;
	});
}

function scanOsSchedulesSync(nowMs: number): { items: CachedOsItem[]; cronCount: number } {
	const items: CachedOsItem[] = [];
	let cronCount = 0;
	const nowDate = new Date(nowMs);
	let oneshots: ReturnType<typeof listOneShots> = [];

	// 1. Persistent CronCreate jobs + 2. One-shot /schedule jobs (single LaunchAgents readdir)
	if (platform() === "darwin") {
		const dir = join(homedir(), "Library", "LaunchAgents");
		try {
			const allFiles = readdirSync(dir);
			const cronFiles = allFiles.filter(isCronPlistFile);
			cronCount = cronFiles.length;
			let statusMap = new Map<string, string>();
			if (cronFiles.length > 0) {
				const loaded = spawnSync("launchctl", ["list"], {
					encoding: "utf8",
					timeout: 2_000,
				});
				statusMap = parseLaunchctlStatusMap(loaded.status === 0 ? (loaded.stdout ?? "") : "");
			}
			for (const f of cronFiles) {
				const fullLabel = f.slice(0, -".plist".length);
				const prefix = fullLabel.startsWith(CRON_PREFIX) ? CRON_PREFIX : LEGACY_CRON_PREFIX;
				const shortLabel = fullLabel.slice(prefix.length);
				const fullPath = join(dir, f);
				try {
					const xml = readFileSync(fullPath, "utf8");
					let anchorMs: number | undefined;
					try {
						anchorMs = statSync(fullPath).mtimeMs;
					} catch {
						anchorMs = undefined;
					}
					const logPath = extractPlistString(xml, "StandardOutPath") ?? undefined;
					if (logPath && existsSync(logPath)) {
						try {
							const logMtime = statSync(logPath).mtimeMs;
							if (logMtime > (anchorMs ?? 0)) anchorMs = logMtime;
						} catch {
							// ignore log stat error
						}
					}
					items.push(buildCronItemFromXml(f, xml, anchorMs, nowDate, statusMap));
				} catch {
					items.push({
						uid: `cron:${shortLabel}`,
						id: shortLabel,
						source: "cron",
						title: shortLabel,
						cadence: "(unreadable plist)",
						nextFireAt: null,
						prompt: "(prompt unknown)",
						status: "unreadable",
					});
				}
			}
			oneshots = listOneShotsFromFiles(allFiles, dir);
		} catch {
			// LaunchAgents missing or unreadable
		}
	} else {
		try {
			const res = spawnSync("crontab", ["-l"], { encoding: "utf8", timeout: 2_000 });
			if (res.status === 0) {
				const lines = (res.stdout ?? "")
					.split("\n")
					.filter((l) => l.includes(".nakata/cron-") || l.includes(".svelka/cron-"));
				cronCount = lines.length;
				lines.forEach((line, idx) => {
					const parsed = parseCrontabNakataLine(line, nowDate, idx);
					if (parsed) items.push(parsed);
				});
			}
		} catch {
			// crontab unavailable
		}
		oneshots = listOneShots();
	}

	for (const job of oneshots) {
		const nextFireAt = job.fireAt.getTime();
		items.push({
			uid: `oneshot:${job.label}`,
			id: job.label,
			source: "oneshot",
			title: job.label.replace(/^com\.nakata\.oneshot\./, "once-"),
			cadence: "one-shot",
			nextFireAt,
			clockText: formatLocalClock(nextFireAt),
			prompt: job.task,
			status: "launchd one-shot",
			logPath: join(homedir(), ".nakata", `oneshot-${job.label}.log`),
		});
	}

	// 3. ScheduleTask bot routines (task-*)
	collectBotTasks(nowMs, nowDate, items);
	sortCachedOsItems(items);

	return { items, cronCount };
}

async function scanOsSchedulesAsync(nowMs: number): Promise<{ items: CachedOsItem[]; cronCount: number }> {
	const items: CachedOsItem[] = [];
	let cronCount = 0;
	const nowDate = new Date(nowMs);
	let oneshots: ReturnType<typeof listOneShots> = [];

	if (platform() === "darwin") {
		const dir = join(homedir(), "Library", "LaunchAgents");
		try {
			const allFiles = await readdir(dir);
			const cronFiles = allFiles.filter(isCronPlistFile);
			cronCount = cronFiles.length;
			const [launchctlText, oneshotJobs, cronItems] = await Promise.all([
				cronFiles.length > 0 ? spawnTextAsync("launchctl", ["list"], 2_000) : Promise.resolve(""),
				listOneShotsFromFilesAsync(allFiles, dir),
				Promise.all(
					cronFiles.map(async (f) => {
						const fullLabel = f.slice(0, -".plist".length);
						const prefix = fullLabel.startsWith(CRON_PREFIX) ? CRON_PREFIX : LEGACY_CRON_PREFIX;
						const shortLabel = fullLabel.slice(prefix.length);
						const fullPath = join(dir, f);
						try {
							const [xml, st] = await Promise.all([
								readFile(fullPath, "utf8"),
								stat(fullPath).catch(() => null),
							]);
							let anchorMs = st?.mtimeMs;
							const logPath = extractPlistString(xml, "StandardOutPath") ?? undefined;
							if (logPath) {
								const logSt = await stat(logPath).catch(() => null);
								if (logSt && logSt.mtimeMs > (anchorMs ?? 0)) anchorMs = logSt.mtimeMs;
							}
							return { f, xml, anchorMs, ok: true as const, shortLabel };
						} catch {
							return { f, xml: "", anchorMs: undefined, ok: false as const, shortLabel };
						}
					}),
				),
			]);
			const statusMap = parseLaunchctlStatusMap(launchctlText);
			for (const entry of cronItems) {
				if (entry.ok) {
					items.push(buildCronItemFromXml(entry.f, entry.xml, entry.anchorMs, nowDate, statusMap));
				} else {
					items.push({
						uid: `cron:${entry.shortLabel}`,
						id: entry.shortLabel,
						source: "cron",
						title: entry.shortLabel,
						cadence: "(unreadable plist)",
						nextFireAt: null,
						prompt: "(prompt unknown)",
						status: "unreadable",
					});
				}
			}
			oneshots = oneshotJobs;
		} catch {
			// LaunchAgents missing or unreadable
		}
	} else {
		const out = await spawnTextAsync("crontab", ["-l"], 2_000);
		if (out) {
			const lines = out
				.split("\n")
				.filter((l) => l.includes(".nakata/cron-") || l.includes(".svelka/cron-"));
			cronCount = lines.length;
			lines.forEach((line, idx) => {
				const parsed = parseCrontabNakataLine(line, nowDate, idx);
				if (parsed) items.push(parsed);
			});
		}
		oneshots = listOneShots();
	}

	for (const job of oneshots) {
		const nextFireAt = job.fireAt.getTime();
		items.push({
			uid: `oneshot:${job.label}`,
			id: job.label,
			source: "oneshot",
			title: job.label.replace(/^com\.nakata\.oneshot\./, "once-"),
			cadence: "one-shot",
			nextFireAt,
			clockText: formatLocalClock(nextFireAt),
			prompt: job.task,
			status: "launchd one-shot",
			logPath: join(homedir(), ".nakata", `oneshot-${job.label}.log`),
		});
	}

	collectBotTasks(nowMs, nowDate, items);
	sortCachedOsItems(items);
	return { items, cronCount };
}

function triggerAsyncOsScan(nowMs: number = Date.now()): Promise<void> {
	if (osScanInFlight) return osScanInFlight;
	const genAtStart = osScanGeneration;
	osScanInFlight = scanOsSchedulesAsync(nowMs)
		.then((scanned) => {
			if (osScanGeneration === genAtStart) {
				cachedOsScan = {
					at: Date.now(),
					items: scanned.items,
					cronCount: scanned.cronCount,
				};
				mergedFrameCache = null;
			}
		})
		.catch(() => {
			// Fail-open: leave existing cache untouched
		})
		.finally(() => {
			osScanInFlight = null;
		});
	return osScanInFlight;
}

/** Explicitly warm up the OS schedule cache asynchronously (for startup or tests). */
export async function warmupScheduleSummaryCache(nowMs: number = Date.now()): Promise<void> {
	await triggerAsyncOsScan(nowMs);
}

const EMPTY_OS_SCAN: { items: CachedOsItem[]; cronCount: number } = { items: [], cronCount: 0 };

function getCachedOsScan(
	nowMs: number,
	allowSyncWhenCold: boolean,
): { items: CachedOsItem[]; cronCount: number } {
	if (cachedOsScan) {
		if (nowMs >= cachedOsScan.at && nowMs - cachedOsScan.at < OS_SCAN_TTL_MS) {
			return cachedOsScan;
		}
		// SWR: return stale snapshot immediately on UI/steady-state paths and refresh in background.
		void triggerAsyncOsScan(nowMs);
		return cachedOsScan;
	}
	if (allowSyncWhenCold) {
		const scanned = scanOsSchedulesSync(nowMs);
		cachedOsScan = { at: nowMs, items: scanned.items, cronCount: scanned.cronCount };
		return cachedOsScan;
	}
	void triggerAsyncOsScan(nowMs);
	return EMPTY_OS_SCAN;
}

/** Fast cached count of persistent CronCreate jobs (never blocks UI on spawnSync). */
export function countPersistentCronJobs(nowMs: number = Date.now()): number {
	if (cachedOsScan) {
		return getCachedOsScan(nowMs, false).cronCount;
	}
	void triggerAsyncOsScan(nowMs);
	if (platform() === "darwin") {
		try {
			return readdirSync(join(homedir(), "Library", "LaunchAgents")).filter(isCronPlistFile).length;
		} catch {
			return 0;
		}
	}
	return 0;
}

function buildSessionFingerprint(
	sessions: ReturnType<typeof listSessionSchedules>,
	wakeup: ReturnType<typeof peekWakeup>,
): { sessionKey: string; wakeupKey: string } {
	let sessionKey = "";
	for (let i = 0; i < sessions.length; i++) {
		const s = sessions[i]!;
		sessionKey += `${s.id}:${s.nextFireAt}:${s.fireCount};`;
	}
	const wakeupKey = wakeup ? `${wakeup.scheduledAt}:${wakeup.delayMs}:${wakeup.reason}` : "";
	return { sessionKey, wakeupKey };
}

/**
 * Internal collector supporting UI non-blocking SWR (`allowSyncWhenCold = false`)
 * vs explicit sync inspection (`allowSyncWhenCold = true`), plus per-frame merged caching.
 */
export function listAllScheduledItemsInternal(
	nowMs?: number,
	allowSyncWhenCold = true,
): ScheduledItemSnapshot[] {
	const implicitNow = nowMs === undefined;
	const resolvedNow = nowMs ?? Date.now();
	const os = getCachedOsScan(resolvedNow, allowSyncWhenCold);
	const osScanAt = cachedOsScan?.at ?? -1;
	const sessions = listSessionSchedules();
	const wakeup = peekWakeup();
	const { sessionKey, wakeupKey } = buildSessionFingerprint(sessions, wakeup);

	const cacheHit =
		mergedFrameCache !== null &&
		mergedFrameCache.osGeneration === osScanGeneration &&
		mergedFrameCache.osScanAt === osScanAt &&
		mergedFrameCache.allowSync === allowSyncWhenCold &&
		mergedFrameCache.sessionKey === sessionKey &&
		mergedFrameCache.wakeupKey === wakeupKey &&
		mergedFrameCache.loopRef === activeLoop &&
		(resolvedNow === mergedFrameCache.nowMs ||
			(implicitNow &&
				resolvedNow >= mergedFrameCache.nowMs &&
				resolvedNow - mergedFrameCache.nowMs < 16));
	if (cacheHit && mergedFrameCache) {
		return mergedFrameCache.items;
	}

	const out: ScheduledItemSnapshot[] = [];

	// 1. In-session Schedule timers & 5-field crons
	for (const s of sessions) {
		const remainingMs = Math.max(0, s.nextFireAt - resolvedNow);
		const cadence = shortScheduleCadence({
			cronExpression: s.cronExpression,
			durationSeconds: s.durationSeconds,
		});
		const iterInfo =
			s.kind === "cron"
				? s.maxIterations !== undefined
					? `in-session · run ${s.fireCount}/${s.maxIterations}`
					: s.fireCount > 0
						? `in-session · fired ${s.fireCount}x`
						: "in-session cron"
				: s.cancelOnActivity
					? "in-session timer · cancel on activity"
					: "in-session timer";
		out.push({
			uid: `session:${s.id}`,
			id: s.id,
			source: "session",
			title: s.id,
			cadence,
			cronExpression: s.cronExpression,
			nextFireAt: s.nextFireAt,
			remainingMs,
			remainingText: formatCountdown(remainingMs),
			clockText: formatLocalClock(s.nextFireAt),
			urgent: remainingMs <= 60_000,
			prompt: s.prompt,
			status: iterInfo,
			fireCount: s.fireCount,
			maxIterations: s.maxIterations,
			liveInSession: true,
		});
	}

	// 2. Pending ScheduleWakeup (/loop self-paced delay)
	if (wakeup) {
		const nextFireAt = wakeup.scheduledAt + wakeup.delayMs;
		const remainingMs = Math.max(0, nextFireAt - resolvedNow);
		out.push({
			uid: "wakeup:pending",
			id: "wakeup",
			source: "wakeup",
			title: wakeup.reason || "wakeup",
			cadence: `${formatCountdown(wakeup.delayMs)} wakeup`,
			nextFireAt,
			remainingMs,
			remainingText: formatCountdown(remainingMs),
			clockText: formatLocalClock(nextFireAt),
			urgent: remainingMs <= 60_000,
			prompt: wakeup.prompt,
			status: `loop wakeup · ${wakeup.reason}`,
			liveInSession: true,
		});
	}

	// 3. Active /loop (fixed-interval or when-idle, excluding autonomous goal loop which has its own rail)
	if (activeLoop && !activeLoop.autonomous) {
		const nextFireAt = activeLoop.nextFireAt;
		const remainingMs = nextFireAt !== null ? Math.max(0, nextFireAt - resolvedNow) : null;
		const cadence =
			activeLoop.intervalMs !== null
				? `every ${formatCountdown(activeLoop.intervalMs)}`
				: "when idle";
		out.push({
			uid: "loop:active",
			id: "loop",
			source: "loop",
			title: "loop",
			cadence,
			nextFireAt,
			remainingMs,
			remainingText: remainingMs !== null ? formatCountdown(remainingMs) : "when idle",
			clockText: nextFireAt !== null ? formatLocalClock(nextFireAt) : undefined,
			urgent: remainingMs !== null && remainingMs <= 60_000,
			prompt: activeLoop.prompt,
			status: `active /loop · iter #${activeLoop.iterations}${activeLoop.checkpoint ? " · checkpoint" : ""}`,
			fireCount: activeLoop.iterations,
			liveInSession: true,
		});
	}

	// 4. Cached OS schedules (CronCreate, /schedule one-shot, ScheduleTask)
	for (const item of os.items) {
		let nextFireAt = item.nextFireAt;
		let clockText = item.clockText;
		// If a cached nextFireAt just elapsed while cached, advance cron cleanly in memory.
		if (nextFireAt !== null && nextFireAt <= resolvedNow && item.parsedCron) {
			const advanced = nextCronDate(item.parsedCron, new Date(resolvedNow));
			if (advanced) {
				nextFireAt = advanced.getTime();
				clockText = formatLocalClock(nextFireAt);
			}
		}
		const remainingMs = nextFireAt !== null ? Math.max(0, nextFireAt - resolvedNow) : null;
		out.push({
			uid: item.uid,
			id: item.id,
			source: item.source,
			title: item.title,
			cadence: item.cadence,
			cronExpression: item.cronExpression,
			nextFireAt,
			remainingMs,
			remainingText: remainingMs !== null ? formatCountdown(remainingMs) : "scheduled",
			clockText,
			urgent: remainingMs !== null && remainingMs <= 60_000,
			prompt: item.prompt,
			status: item.status,
			logPath: item.logPath,
			liveInSession: false,
		});
	}

	out.sort((a, b) => {
		const aTime = a.nextFireAt ?? Number.POSITIVE_INFINITY;
		const bTime = b.nextFireAt ?? Number.POSITIVE_INFINITY;
		if (aTime !== bTime) return aTime - bTime;
		if (a.liveInSession !== b.liveInSession) return a.liveInSession ? -1 : 1;
		return a.title < b.title ? -1 : a.title > b.title ? 1 : 0;
	});

	mergedFrameCache = {
		nowMs: resolvedNow,
		osGeneration: osScanGeneration,
		osScanAt,
		allowSync: allowSyncWhenCold,
		sessionKey,
		wakeupKey,
		loopRef: activeLoop,
		items: out,
	};

	return out;
}

/**
 * Collect every active scheduled job (in-session Schedule, /loop, ScheduleWakeup,
 * persistent CronCreate, one-shot /schedule, ScheduleTask), sorted by soonest
 * nextFireAt with live countdown strings computed for `nowMs`.
 */
export function listAllScheduledItems(nowMs?: number): ScheduledItemSnapshot[] {
	return listAllScheduledItemsInternal(nowMs, true);
}

/**
 * True when an item belongs in the active composer strip / urgent foreground UI:
 *   - always true for session-scoped Schedule timers/crons, /loop, and ScheduleWakeup
 *   - true for external/OS jobs (CronCreate, /schedule, ScheduleTask) only when imminent (<= 1h)
 * Distant OS crons (hours or days out) stay accessible via /cron and the compact footer count.
 */
export function isForegroundSchedule(item: ScheduledItemSnapshot): boolean {
	if (item.liveInSession) return true;
	return item.remainingMs !== null && item.remainingMs <= IMMINENT_OS_SCHEDULE_MS;
}

/** Return only active in-session schedules/loops and imminent (< 1h) OS schedules. */
export function listForegroundScheduledItems(nowMs?: number): ScheduledItemSnapshot[] {
	return listAllScheduledItemsInternal(nowMs, false).filter(isForegroundSchedule);
}

/** Remove a persistent CronCreate job directly by short or prefixed label. */
function removePersistentCronByLabel(rawLabel: string): { ok: boolean; message: string } {
	let label = rawLabel.trim();
	if (label.startsWith(CRON_PREFIX)) label = label.slice(CRON_PREFIX.length);
	if (label.startsWith(LEGACY_CRON_PREFIX)) label = label.slice(LEGACY_CRON_PREFIX.length);
	if (!label || /\s/.test(label)) return { ok: false, message: "Invalid cron label." };

	if (platform() === "darwin") {
		const dir = join(homedir(), "Library", "LaunchAgents");
		for (const prefix of [CRON_PREFIX, LEGACY_CRON_PREFIX]) {
			const plistPath = join(dir, `${prefix}${label}.plist`);
			if (existsSync(plistPath)) {
				spawnSync("launchctl", ["unload", plistPath], { encoding: "utf8", timeout: 5_000 });
				try {
					unlinkSync(plistPath);
					invalidateScheduleSummaryCache();
					return { ok: true, message: `Removed cron job "${label}".` };
				} catch (err) {
					return {
						ok: false,
						message: `Failed to delete plist: ${err instanceof Error ? err.message : String(err)}`,
					};
				}
			}
		}
		return { ok: false, message: `No cron job named "${label}".` };
	}

	const read = spawnSync("crontab", ["-l"], { encoding: "utf8", timeout: 5_000 });
	if (read.status !== 0) return { ok: false, message: `No crontab found for "${label}".` };
	const markers = [`.nakata/cron-${label}.log`, `.svelka/cron-${label}.log`];
	const lines = (read.stdout ?? "").split("\n");
	const kept = lines.filter((l) => !markers.some((m) => l.includes(m)));
	if (kept.length === lines.length) return { ok: false, message: `No cron job named "${label}".` };
	const write = spawnSync("crontab", ["-"], {
		input: `${kept.join("\n").replace(/\n+$/, "")}\n`,
		encoding: "utf8",
		timeout: 5_000,
	});
	if (write.status !== 0) {
		return { ok: false, message: write.stderr?.trim() || "Failed to update crontab." };
	}
	invalidateScheduleSummaryCache();
	return { ok: true, message: `Removed cron job "${label}".` };
}

/**
 * Cancel/remove any scheduled item by its uid (`session:...`, `cron:...`, etc.)
 * or plain id/label across all 5 schedule sources.
 */
export function cancelScheduledItem(target: string): { ok: boolean; message: string } {
	const raw = target.trim();
	if (!raw) return { ok: false, message: "Specify a schedule or cron id to cancel." };

	const colon = raw.indexOf(":");
	const explicitSource = colon > 0 ? raw.slice(0, colon) : null;
	const id = explicitSource ? raw.slice(colon + 1) : raw;

	if (!explicitSource || explicitSource === "session") {
		const removed = cancelSessionSchedule(id);
		if (removed) return { ok: true, message: `Cancelled session schedule "${removed.id}".` };
		if (explicitSource === "session") return { ok: false, message: `No session schedule "${id}".` };
	}

	if (!explicitSource || explicitSource === "wakeup") {
		if (explicitSource === "wakeup" || id === "wakeup") {
			if (peekWakeup()) {
				clearWakeup();
				return { ok: true, message: "Cleared pending loop wakeup." };
			}
		}
		if (explicitSource === "wakeup") return { ok: false, message: "No pending wakeup." };
	}

	if (!explicitSource || explicitSource === "loop") {
		if (explicitSource === "loop" || id === "loop") {
			if (loopStopCallback && loopStopCallback()) {
				return { ok: true, message: "Stopped active /loop." };
			}
			if (activeLoop) {
				activeLoop = null;
				return { ok: true, message: "Stopped active /loop." };
			}
		}
		if (explicitSource === "loop") return { ok: false, message: "No active /loop." };
	}

	if (!explicitSource || explicitSource === "oneshot") {
		const oneshotRes = removeOneShot(id);
		if (oneshotRes.ok) {
			invalidateScheduleSummaryCache();
			return { ok: true, message: `Cancelled one-shot "${id}".` };
		}
		if (explicitSource === "oneshot") {
			return { ok: false, message: oneshotRes.error ?? `Failed to cancel "${id}".` };
		}
	}

	if (!explicitSource || explicitSource === "cron") {
		const cronRes = removePersistentCronByLabel(id);
		if (cronRes.ok) return cronRes;
		if (explicitSource === "cron") return cronRes;
	}

	if (!explicitSource || explicitSource === "task") {
		const botName = id.startsWith(TASK_PREFIX) ? id : `${TASK_PREFIX}${id}`;
		if (removeBot(botName, homedir())) {
			invalidateScheduleSummaryCache();
			return { ok: true, message: `Cancelled scheduled task "${id}".` };
		}
		if (explicitSource === "task") return { ok: false, message: `No scheduled task "${id}".` };
	}

	return { ok: false, message: `No active schedule or cron matching "${raw}".` };
}

/** Render a complete plain-text listing of every active schedule & cron (for /cron list & /schedule list). */
export function renderUnifiedScheduleList(nowMs: number = Date.now()): string {
	const items = listAllScheduledItems(nowMs);
	if (items.length === 0) {
		return "No active schedules or crons.\nUse /schedule <when> <task>, /loop <interval> <prompt>, Schedule, or CronCreate.";
	}

	const lines: string[] = [`Active schedules & crons (${items.length}):`, ""];
	items.forEach((item, idx) => {
		const when =
			item.remainingMs !== null
				? `${formatInCountdown(item.remainingMs, item.remainingText)}${item.clockText ? ` (${item.clockText})` : ""}`
				: item.remainingText;
		const exprSuffix =
			item.cronExpression && !item.cadence.includes(item.cronExpression)
				? ` [${item.cronExpression}]`
				: "";
		lines.push(
			`${idx + 1}. ${item.title}  [${item.source} · ${item.status}]`,
			`   schedule: ${item.cadence}${exprSuffix} · next ${when}`,
			`   content:  ${compactPromptText(item.prompt, 160)}`,
		);
		if (item.logPath) {
			lines.push(`   log:      ${item.logPath}`);
		}
	});
	lines.push("", "Cancel with /cron rm <id|number> or /schedule rm <id|number>.");
	return lines.join("\n");
}
