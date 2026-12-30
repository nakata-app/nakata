import { randomBytes } from "node:crypto";
import {
	chmodSync,
	closeSync,
	existsSync,
	lstatSync,
	openSync,
	readFileSync,
	readdirSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
	type Stats,
	writeFileSync,
} from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { runtimeHome } from "../profile/runtime.ts";

const DAY_MS = 86_400_000;
const WEEK_DAYS = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export interface TokenActivity {
	daily: Map<string, number>;
	/** Per-local-calendar-day cost in USD, summed across every session. */
	dailyCost: Map<string, number>;
	lifetime: number;
	peak: number;
	streak: number;
	bestStreak: number;
	longestTaskMs: number;
	/** Model statistics cover metered turns recorded after attribution became available. */
	models?: Map<string, { turns: number; tokens: number }>;
}

function dayKey(date: Date): string {
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function collectActivityFiles(root: string): { usage: string[]; jsonl: string[] } {
	const usage: string[] = [];
	const jsonl: string[] = [];
	if (!existsSync(root)) return { usage, jsonl };
	for (const project of readdirSync(root, { withFileTypes: true })) {
		if (!project.isDirectory()) continue;
		const dir = join(root, project.name);
		try {
			for (const file of readdirSync(dir)) {
				if (file.endsWith(".usage.json")) usage.push(join(dir, file));
				else if (file.endsWith(".jsonl")) jsonl.push(join(dir, file));
			}
		} catch { /* a concurrent session cleanup may remove a directory */ }
	}
	return { usage, jsonl };
}

const INDEX_VERSION = 2;

interface UsageEntry {
	k: "u";
	m: number;
	s: number;
	i: number;
	o: number;
	dc: Record<string, number>;
	dl: Record<string, number>;
	mt: Record<string, { turns: number; tokens: number }>;
}
interface TaskEntry {
	k: "t";
	m: number;
	s: number;
	t: number;
}
type IndexEntry = UsageEntry | TaskEntry;
interface ActivityIndex {
	v: number;
	files: Record<string, IndexEntry>;
}

const MAX_INDEX_BYTES = 64 * 1024 * 1024;
const MAX_CACHED_HOMES = 8;
const activityMemoryCache = new Map<string, { ino: number; ctimeMs: number; mtimeMs: number; size: number; activity: TokenActivity }>();
const inflightRefresh = new Map<string, Promise<void>>();
const lastRefreshAt = new Map<string, number>();
const REFRESH_COOLDOWN_MS = 15_000;

function indexPath(home: string): string {
	return join(home, ".svelka", "activity-index.json");
}

function statRegularIndex(home: string): Stats | undefined {
	try {
		const st = lstatSync(indexPath(home));
		if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_INDEX_BYTES) return undefined;
		return st;
	} catch {
		return undefined;
	}
}

export function hasActivityIndex(home: string = runtimeHome()): boolean {
	return statRegularIndex(home) !== undefined;
}

function loadIndex(home: string): Record<string, IndexEntry> {
	if (!statRegularIndex(home)) return {};
	try {
		const idx = JSON.parse(readFileSync(indexPath(home), "utf8")) as ActivityIndex;
		if (idx && idx.v === INDEX_VERSION && idx.files && typeof idx.files === "object" && !Array.isArray(idx.files)) {
			return idx.files;
		}
	} catch {}
	return {};
}

function saveIndex(home: string, files: Record<string, IndexEntry>): void {
	const target = indexPath(home);
	if (!existsSync(dirname(target))) return;
	activityMemoryCache.delete(home);
	const tmp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	try {
		writeFileSync(tmp, JSON.stringify({ v: INDEX_VERSION, files }), { encoding: "utf8", mode: 0o600 });
		renameSync(tmp, target);
		chmodSync(target, 0o600);
	} catch {
		try { rmSync(tmp, { force: true }); } catch {}
	}
}

function readUsageEntry(path: string, mtimeMs: number, size: number, mtime: Date): UsageEntry {
	const dc: Record<string, number> = {};
	const dl: Record<string, number> = {};
	const mt: Record<string, { turns: number; tokens: number }> = {};
	let input = 0;
	let output = 0;
	try {
		const value = JSON.parse(readFileSync(path, "utf8")) as {
			input?: number;
			output?: number;
			daily?: Record<string, number>;
			dailyCostUsd?: Record<string, number>;
			modelTotals?: Record<string, { turns?: number; tokens?: number }>;
		};
		if (value.dailyCostUsd) {
			for (const [day, cost] of Object.entries(value.dailyCostUsd)) {
				if (Number.isFinite(cost) && cost > 0) dc[day] = cost;
			}
		}
		if (value.modelTotals && typeof value.modelTotals === "object" && !Array.isArray(value.modelTotals)) {
			for (const [model, entry] of Object.entries(value.modelTotals)) {
				if (!model || model.length > 160 || model === "__proto__" || model === "constructor" || !/^[A-Za-z0-9_./:@+\-]+$/u.test(model) || !entry || typeof entry !== "object") continue;
				const turns = Number.isSafeInteger(entry.turns) && entry.turns! >= 0 ? entry.turns! : 0;
				const tokens = Number.isFinite(entry.tokens) && entry.tokens! >= 0 ? entry.tokens! : 0;
				if (turns === 0 && tokens === 0) continue;
				mt[model] = { turns, tokens };
			}
		}
		input = Math.max(0, value.input ?? 0);
		output = Math.max(0, value.output ?? 0);
		const total = input + output;
		if (value.daily && Object.keys(value.daily).length > 0) {
			for (const [day, tokens] of Object.entries(value.daily)) {
				if (Number.isFinite(tokens) && tokens > 0) dl[day] = tokens;
			}
		} else if (total > 0) {
			dl[dayKey(mtime)] = total;
		}
	} catch {}
	return { k: "u", m: mtimeMs, s: size, i: input, o: output, dc, dl, mt };
}

const TIMESTAMP_RE = /"timestamp"\s*:\s*"([^"]{10,40})"/g;
const TASK_DURATION_FULL_SCAN_LIMIT = 262_144; // 256 KB
const TASK_DURATION_SAMPLE_BYTES = 32_768; // 32 KB head + 32 KB tail for huge transcripts
const IDLE_GAP_MS = 6 * 60 * 60 * 1000;

function extractTimestamps(text: string): number[] {
	const times: number[] = [];
	TIMESTAMP_RE.lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = TIMESTAMP_RE.exec(text)) !== null) {
		const time = Date.parse(match[1]!);
		if (Number.isFinite(time)) times.push(time);
	}
	return times;
}

function longestActiveSpan(times: number[]): number {
	if (times.length < 2) return 0;
	times.sort((a, b) => a - b);
	let start = times[0]!;
	let previous = start;
	let longest = 0;
	for (let i = 1; i < times.length; i++) {
		const time = times[i]!;
		// A resumed session can span weeks. Six idle hours ends one active task.
		if (time - previous > IDLE_GAP_MS) start = time;
		longest = Math.max(longest, time - start);
		previous = time;
	}
	return longest;
}

function taskDuration(path: string, size?: number): number {
	try {
		const fileSize = size ?? statSync(path).size;
		if (fileSize === 0) return 0;
		if (fileSize <= TASK_DURATION_FULL_SCAN_LIMIT) {
			return longestActiveSpan(extractTimestamps(readFileSync(path, "utf8")));
		}
		// Large session transcripts (multi-MB tool outputs / base64 images): sample
		// head + tail in O(1) I/O instead of synchronously parsing hundreds of MB.
		const fd = openSync(path, "r");
		try {
			const headBuf = Buffer.allocUnsafe(TASK_DURATION_SAMPLE_BYTES);
			const headRead = readSync(fd, headBuf, 0, TASK_DURATION_SAMPLE_BYTES, 0);
			const tailOffset = Math.max(0, fileSize - TASK_DURATION_SAMPLE_BYTES);
			const tailBuf = Buffer.allocUnsafe(TASK_DURATION_SAMPLE_BYTES);
			const tailRead = readSync(fd, tailBuf, 0, TASK_DURATION_SAMPLE_BYTES, tailOffset);
			const times = [
				...extractTimestamps(headBuf.subarray(0, headRead).toString("utf8")),
				...extractTimestamps(tailBuf.subarray(0, tailRead).toString("utf8")),
			];
			return longestActiveSpan(times);
		} finally {
			closeSync(fd);
		}
	} catch {
		return 0;
	}
}

export interface LoadTokenActivityOptions {
	/** Skip scanning unindexed `.jsonl` files for `longestTaskMs` (reuses cached
	 *  index entries instead). Keeps `/usage` instant on large workspaces. */
	skipTaskDurations?: boolean;
}

/** Read-only aggregation across every local Svelka project. */
export function loadTokenActivity(
	home: string = runtimeHome(),
	options?: LoadTokenActivityOptions,
): TokenActivity {
	const root = join(home, ".svelka", "projects");
	const daily = new Map<string, number>();
	const dailyCost = new Map<string, number>();
	const models = new Map<string, { turns: number; tokens: number }>();
	let lifetime = 0;
	const cached = loadIndex(home);
	const next: Record<string, IndexEntry> = {};
	let dirty = false;
	const files = collectActivityFiles(root);
	for (const path of files.usage) {
		let st: ReturnType<typeof statSync>;
		try {
			st = statSync(path);
		} catch {
			continue;
		}
		let entry = cached[path];
		if (!entry || entry.k !== "u" || entry.m !== st.mtimeMs || entry.s !== st.size) {
			entry = readUsageEntry(path, st.mtimeMs, st.size, st.mtime);
			dirty = true;
		}
		next[path] = entry;
		lifetime += entry.i + entry.o;
		for (const [day, cost] of Object.entries(entry.dc)) {
			dailyCost.set(day, (dailyCost.get(day) ?? 0) + cost);
		}
		for (const [day, tokens] of Object.entries(entry.dl)) {
			daily.set(day, (daily.get(day) ?? 0) + tokens);
		}
		for (const [model, totals] of Object.entries(entry.mt)) {
			const prev = models.get(model) ?? { turns: 0, tokens: 0 };
			models.set(model, { turns: prev.turns + totals.turns, tokens: prev.tokens + totals.tokens });
		}
	}

	const activeDays = [...daily.entries()].filter(([, n]) => n > 0).sort(([a], [b]) => a.localeCompare(b));
	let bestStreak = 0;
	let run = 0;
	let previous = 0;
	for (const [day] of activeDays) {
		const time = new Date(`${day}T12:00:00`).getTime();
		run = previous && Math.round((time - previous) / DAY_MS) === 1 ? run + 1 : 1;
		bestStreak = Math.max(bestStreak, run);
		previous = time;
	}
	const today = dayKey(new Date());
	const yesterday = dayKey(new Date(Date.now() - DAY_MS));
	let cursor = daily.has(today) ? new Date(`${today}T12:00:00`) : daily.has(yesterday) ? new Date(`${yesterday}T12:00:00`) : null;
	let streak = 0;
	while (cursor && daily.has(dayKey(cursor))) { streak++; cursor = new Date(cursor.getTime() - DAY_MS); }
	let longestTaskMs = 0;
	if (options?.skipTaskDurations) {
		for (const path of files.jsonl) {
			const entry = cached[path];
			if (entry && entry.k === "t") {
				next[path] = entry;
				longestTaskMs = Math.max(longestTaskMs, entry.t);
			}
		}
	} else {
		for (const path of files.jsonl) {
			let st: ReturnType<typeof statSync>;
			try {
				st = statSync(path);
			} catch {
				continue;
			}
			let entry = cached[path];
			if (!entry || entry.k !== "t" || entry.m !== st.mtimeMs || entry.s !== st.size) {
				entry = { k: "t", m: st.mtimeMs, s: st.size, t: taskDuration(path, st.size) };
				dirty = true;
			}
			next[path] = entry;
			longestTaskMs = Math.max(longestTaskMs, entry.t);
		}
	}
	if (dirty || (!options?.skipTaskDurations && Object.keys(next).length !== Object.keys(cached).length)) {
		saveIndex(home, next);
	}
	return { daily, dailyCost, lifetime, peak: Math.max(0, ...daily.values()), streak, bestStreak, longestTaskMs, models };
}

function aggregateIndexEntries(entries: Iterable<IndexEntry>): TokenActivity {
	const daily = new Map<string, number>();
	const dailyCost = new Map<string, number>();
	const models = new Map<string, { turns: number; tokens: number }>();
	let lifetime = 0;
	let longestTaskMs = 0;

	for (const entry of entries) {
		if (entry.k === "u") {
			lifetime += entry.i + entry.o;
			for (const [day, cost] of Object.entries(entry.dc)) {
				dailyCost.set(day, (dailyCost.get(day) ?? 0) + cost);
			}
			for (const [day, tokens] of Object.entries(entry.dl)) {
				daily.set(day, (daily.get(day) ?? 0) + tokens);
			}
			for (const [model, totals] of Object.entries(entry.mt)) {
				const prev = models.get(model) ?? { turns: 0, tokens: 0 };
				models.set(model, { turns: prev.turns + totals.turns, tokens: prev.tokens + totals.tokens });
			}
		} else if (entry.k === "t") {
			longestTaskMs = Math.max(longestTaskMs, entry.t);
		}
	}

	const activeDays = [...daily.entries()].filter(([, n]) => n > 0).sort(([a], [b]) => a.localeCompare(b));
	let bestStreak = 0;
	let run = 0;
	let previous = 0;
	for (const [day] of activeDays) {
		const time = new Date(`${day}T12:00:00`).getTime();
		run = previous && Math.round((time - previous) / DAY_MS) === 1 ? run + 1 : 1;
		bestStreak = Math.max(bestStreak, run);
		previous = time;
	}
	const today = dayKey(new Date());
	const yesterday = dayKey(new Date(Date.now() - DAY_MS));
	let cursor = daily.has(today) ? new Date(`${today}T12:00:00`) : daily.has(yesterday) ? new Date(`${yesterday}T12:00:00`) : null;
	let streak = 0;
	while (cursor && daily.has(dayKey(cursor))) {
		streak++;
		cursor = new Date(cursor.getTime() - DAY_MS);
	}
	return {
		daily,
		dailyCost,
		lifetime,
		peak: Math.max(0, ...daily.values()),
		streak,
		bestStreak,
		longestTaskMs,
		models,
	};
}

/**
 * Instant zero-walk snapshot from `activity-index.json`. Never touches the
 * project directory tree (which can hold tens of thousands of project dirs),
 * keeping interactive `/usage` open under ~40ms while `loadTokenActivityAsync`
 * reconciles new files asynchronously in the background.
 */
export function loadTokenActivityFromIndex(home: string = runtimeHome()): TokenActivity {
	const st = statRegularIndex(home);
	if (!st) {
		activityMemoryCache.delete(home);
		return aggregateIndexEntries([]);
	}
	const mem = activityMemoryCache.get(home);
	if (mem && mem.ino === st.ino && mem.ctimeMs === st.ctimeMs && mem.mtimeMs === st.mtimeMs && mem.size === st.size) {
		return mem.activity;
	}
	const cached = loadIndex(home);
	const activity = aggregateIndexEntries(Object.values(cached));
	if (activityMemoryCache.size >= MAX_CACHED_HOMES) {
		const oldest = activityMemoryCache.keys().next().value;
		if (oldest !== undefined) activityMemoryCache.delete(oldest);
	}
	activityMemoryCache.set(home, { ino: st.ino, ctimeMs: st.ctimeMs, mtimeMs: st.mtimeMs, size: st.size, activity });
	return activity;
}

/**
 * Trigger a deduplicated, throttled background refresh of `activity-index.json`.
 * Never throws or blocks interactive `/usage` rendering.
 */
export function refreshTokenActivityInBackground(
	home: string = runtimeHome(),
	force = false,
): void {
	const now = Date.now();
	if (inflightRefresh.has(home)) return;
	const prev = lastRefreshAt.get(home) ?? 0;
	if (!force && now - prev < REFRESH_COOLDOWN_MS) return;
	lastRefreshAt.set(home, now);
	const task = loadTokenActivityAsync(home)
		.then(() => {})
		.catch(() => {})
		.finally(() => {
			inflightRefresh.delete(home);
		});
	inflightRefresh.set(home, task);
}

async function collectActivityFilesAsync(
	root: string,
	yieldTick: () => Promise<void>,
): Promise<{ usage: string[]; jsonl: string[] }> {
	const usage: string[] = [];
	const jsonl: string[] = [];
	if (!existsSync(root)) return { usage, jsonl };
	let projects;
	try {
		projects = await readdir(root, { withFileTypes: true });
	} catch {
		return { usage, jsonl };
	}
	const dirs = projects.filter((p) => p.isDirectory()).map((p) => join(root, p.name));
	const BATCH = 64;
	for (let i = 0; i < dirs.length; i += BATCH) {
		if (i > 0) await yieldTick();
		const slice = dirs.slice(i, i + BATCH);
		const results = await Promise.all(
			slice.map(async (dir) => {
				try {
					return { dir, files: await readdir(dir) };
				} catch {
					return { dir, files: [] as string[] };
				}
			}),
		);
		for (const { dir, files } of results) {
			for (const file of files) {
				if (file.endsWith(".usage.json")) usage.push(join(dir, file));
				else if (file.endsWith(".jsonl")) jsonl.push(join(dir, file));
			}
		}
	}
	return { usage, jsonl };
}

/** Non-blocking incremental activity loader that yields between batches so the TUI never freezes. */
export async function loadTokenActivityAsync(
	home: string = runtimeHome(),
	options?: LoadTokenActivityOptions,
): Promise<TokenActivity> {
	const root = join(home, ".svelka", "projects");
	const cached = loadIndex(home);
	const next: Record<string, IndexEntry> = {};
	let dirty = false;
	const yieldTick = () => new Promise<void>((resolve) => setImmediate(resolve));
	const files = await collectActivityFilesAsync(root, yieldTick);

	const STAT_BATCH = 64;
	for (let i = 0; i < files.usage.length; i += STAT_BATCH) {
		if (i > 0) await yieldTick();
		const slice = files.usage.slice(i, i + STAT_BATCH);
		const stats = await Promise.all(
			slice.map(async (path) => {
				try {
					return { path, st: await stat(path) };
				} catch {
					return null;
				}
			}),
		);
		for (const item of stats) {
			if (!item) continue;
			const { path, st } = item;
			let entry = cached[path];
			if (!entry || entry.k !== "u" || entry.m !== st.mtimeMs || entry.s !== st.size) {
				entry = readUsageEntry(path, st.mtimeMs, st.size, st.mtime);
				dirty = true;
			}
			next[path] = entry;
		}
	}

	if (options?.skipTaskDurations) {
		for (const path of files.jsonl) {
			const entry = cached[path];
			if (entry && entry.k === "t") next[path] = entry;
		}
	} else {
		for (let i = 0; i < files.jsonl.length; i += STAT_BATCH) {
			if (i > 0) await yieldTick();
			const slice = files.jsonl.slice(i, i + STAT_BATCH);
			const stats = await Promise.all(
				slice.map(async (path) => {
					try {
						return { path, st: await stat(path) };
					} catch {
						return null;
					}
				}),
			);
			for (const item of stats) {
				if (!item) continue;
				const { path, st } = item;
				let entry = cached[path];
				if (!entry || entry.k !== "t" || entry.m !== st.mtimeMs || entry.s !== st.size) {
					entry = { k: "t", m: st.mtimeMs, s: st.size, t: taskDuration(path, st.size) };
					dirty = true;
				}
				next[path] = entry;
			}
		}
	}

	if (dirty || (!options?.skipTaskDurations && Object.keys(next).length !== Object.keys(cached).length)) {
		saveIndex(home, next);
	}
	const activity = aggregateIndexEntries(Object.values(next));
	const st = statRegularIndex(home);
	if (st) {
		activityMemoryCache.set(home, { ino: st.ino, ctimeMs: st.ctimeMs, mtimeMs: st.mtimeMs, size: st.size, activity });
	}
	return activity;
}

/** Highest metered-token models first; legacy un-attributed sessions are excluded. */
export function rankedModels(activity: Pick<TokenActivity, "models">): { model: string; turns: number; tokens: number }[] {
	return [...(activity.models ?? new Map()).entries()]
		.map(([model, totals]) => ({ model, turns: totals.turns, tokens: totals.tokens }))
		.sort((a, b) => b.tokens - a.tokens || b.turns - a.turns || (a.model < b.model ? -1 : a.model > b.model ? 1 : 0));
}

/** Sum of per-day cost (USD) over the last `days` calendar days, today inclusive. */
export function recentCost(activity: TokenActivity, days: number): number {
	let sum = 0;
	for (let i = 0; i < days; i++) {
		sum += activity.dailyCost.get(dayKey(new Date(Date.now() - i * DAY_MS))) ?? 0;
	}
	return sum;
}

export function compactTokens(n: number): string {
	if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(n >= 10_000_000_000 ? 0 : 1)}B`;
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 100_000_000 ? 0 : 1)}M`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}K`;
	return String(n);
}

export function formatDuration(ms: number): string {
	const minutes = Math.round(ms / 60_000);
	if (minutes < 60) return `${minutes}m`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function intensityBar(value: number, max: number, width = 18): string {
	const filled = value > 0 ? Math.max(1, Math.round((value / Math.max(1, max)) * width)) : 0;
	return `${"█".repeat(filled)}${"·".repeat(width - filled)}`;
}

function activitySummary(activity: TokenActivity): string {
	return ` Lifetime ${compactTokens(activity.lifetime)} · Peak ${compactTokens(activity.peak)} · Streak ${activity.streak}d (best ${activity.bestStreak}d) · Longest task ${formatDuration(activity.longestTaskMs)}`;
}

export function renderDailyActivity(activity: TokenActivity, now: Date = new Date()): string {
	const end = new Date(now.getFullYear(), now.getMonth(), now.getDate());
	const start = new Date(end.getTime() - 364 * DAY_MS);
	start.setDate(start.getDate() - start.getDay());
	const weeks = 53;
	const values: number[][] = Array.from({ length: 7 }, () => Array(weeks).fill(0));
	const labels = Array(weeks).fill("   ");
	let lastMonth = -1;
	for (let week = 0; week < weeks; week++) {
		const sunday = new Date(start.getTime() + week * 7 * DAY_MS);
		if (sunday.getMonth() !== lastMonth) { labels[week] = MONTHS[sunday.getMonth()]; lastMonth = sunday.getMonth(); }
		for (let day = 0; day < 7; day++) {
			const date = new Date(sunday.getTime() + day * DAY_MS);
			if (date <= end) values[day][week] = activity.daily.get(dayKey(date)) ?? 0;
		}
	}
	const max = Math.max(1, activity.peak);
	const cell = (n: number): string => n === 0 ? "·" : n / max < .25 ? "░" : n / max < .5 ? "▒" : n / max < .75 ? "▓" : "█";
	const monthLine = `     ${labels.map((v) => v.padEnd(2)).join("")}`;
	const rows = values.map((row, i) => ` ${WEEK_DAYS[i]}  ${row.map((n) => cell(n)).join(" ")}`);
	return [
		" Token activity   last 12 months",
		activitySummary(activity),
		"", monthLine, ...rows, "", "   Less · ░ ▒ ▓ █ More", "   [daily] · weekly · cumulative · session",
	].join("\n");
}

export function renderWeeklyActivity(activity: TokenActivity, now: Date = new Date()): string {
	const currentWeek = new Date(now.getFullYear(), now.getMonth(), now.getDate());
	currentWeek.setDate(currentWeek.getDate() - currentWeek.getDay());
	const weeks = Array.from({ length: 12 }, (_, i) => {
		const start = new Date(currentWeek.getTime() - (11 - i) * 7 * DAY_MS);
		let tokens = 0;
		for (let day = 0; day < 7; day++) {
			const date = new Date(start.getTime() + day * DAY_MS);
			if (date <= now) tokens += activity.daily.get(dayKey(date)) ?? 0;
		}
		return { start, tokens };
	});
	const max = Math.max(1, ...weeks.map((w) => w.tokens));
	const rows = weeks.map((week, i) => {
		const end = new Date(week.start.getTime() + 6 * DAY_MS);
		const startLabel = `${MONTHS[week.start.getMonth()]} ${String(week.start.getDate()).padStart(2)}`;
		const endLabel = end.getMonth() === week.start.getMonth()
			? String(end.getDate()).padStart(2)
			: `${MONTHS[end.getMonth()]} ${String(end.getDate()).padStart(2)}`;
		const label = `${startLabel}–${endLabel}`;
		const previous = weeks[i - 1]?.tokens ?? 0;
		const change = previous === 0 ? (week.tokens > 0 ? "new" : "—") : `${week.tokens >= previous ? "+" : ""}${Math.round(((week.tokens - previous) / previous) * 100)}%`;
		return ` ${label.padEnd(13)} ${compactTokens(week.tokens).padStart(7)}  ${intensityBar(week.tokens, max)}  ${change.padStart(5)}`;
	});
	return [
		" Token activity   weekly · last 12 weeks",
		activitySummary(activity),
		"", ` ${"Week".padEnd(13)} ${"Tokens".padStart(7)}  ${"Activity".padEnd(18)}  ${"Δ".padStart(5)}`, ...rows,
		"", "   daily · [weekly] · cumulative · session",
	].join("\n");
}

export function renderCumulativeActivity(activity: TokenActivity, now: Date = new Date()): string {
	const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
	const months = Array.from({ length: 12 }, (_, i) => new Date(monthStart.getFullYear(), monthStart.getMonth() - (11 - i), 1));
	const monthly = months.map((month) => {
		let tokens = 0;
		for (const [day, value] of activity.daily) {
			const date = new Date(`${day}T12:00:00`);
			if (date.getFullYear() === month.getFullYear() && date.getMonth() === month.getMonth()) tokens += value;
		}
		return { month, tokens };
	});
	const max = Math.max(1, ...monthly.map((m) => m.tokens));
	let running = Math.max(0, activity.lifetime - monthly.reduce((sum, m) => sum + m.tokens, 0));
	const rows = monthly.map(({ month, tokens }) => {
		running += tokens;
		const label = `${MONTHS[month.getMonth()]} ${month.getFullYear()}`;
		return ` ${label}  ${compactTokens(tokens).padStart(7)}  ${intensityBar(tokens, max)}  ${compactTokens(running).padStart(10)}`;
	});
	return [
		" Token activity   cumulative · last 12 months",
		activitySummary(activity),
		"", ` ${"Month".padEnd(8)}  ${"Tokens".padStart(7)}  ${"Activity".padEnd(18)}  ${"Lifetime".padStart(10)}`, ...rows,
		"", "   daily · weekly · [cumulative] · session",
	].join("\n");
}
