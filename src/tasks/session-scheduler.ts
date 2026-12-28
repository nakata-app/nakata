// In-session reactive timer and 5-field cron scheduler for Nakata.
//
// Lets the agent schedule one-shot timers (durationSeconds) or recurring
// 5-field crons (cronExpression) that wake THIS live session with full
// conversation context via TUI2's internal system-reminder submit channel.
//
// Lifecycle:
//   - All timers are strictly session-scoped and torn down on cleanup().
//   - Handles are .unref()'d so a forgotten schedule can never wedge process exit.
//   - Headless single-shot (-p) runs do not attach a fire listener; the Schedule
//     tool checks hasScheduleFireListener() and refuses honestly instead of
//     silently arming a dead timer.

export interface ParsedCron {
	readonly expr: string;
	readonly minutes: ReadonlySet<number>;
	readonly hours: ReadonlySet<number>;
	readonly doms: ReadonlySet<number>;
	readonly months: ReadonlySet<number>;
	readonly dows: ReadonlySet<number>;
	readonly domRestricted: boolean;
	readonly dowRestricted: boolean;
}

export interface SessionScheduleSnapshot {
	readonly id: string;
	readonly kind: "timer" | "cron";
	readonly prompt: string;
	readonly durationSeconds?: number;
	readonly cronExpression?: string;
	readonly maxIterations?: number;
	readonly exactTiming: boolean;
	readonly cancelOnActivity: boolean;
	readonly createdAt: number;
	readonly nextFireAt: number;
	readonly fireCount: number;
}

export interface ScheduleFireEvent {
	readonly id: string;
	readonly kind: "timer" | "cron";
	readonly prompt: string;
	readonly cronExpression?: string;
	readonly durationSeconds?: number;
	readonly fireCount: number;
	readonly maxIterations?: number;
	readonly completed: boolean;
	readonly firedAt: number;
	readonly nextFireAt: number | null;
}

export interface CreateScheduleInput {
	readonly id?: string;
	readonly durationSeconds?: number;
	readonly cronExpression?: string;
	readonly prompt: string;
	readonly maxIterations?: number;
	readonly exactTiming?: boolean;
	readonly cancelOnActivity?: boolean;
}

export type ScheduleActivitySource = "user" | "peer" | "background";

export interface SchedulerClock {
	now: () => number;
	setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
	clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
	random: () => number;
}

const DEFAULT_CLOCK: SchedulerClock = {
	now: () => Date.now(),
	setTimeout: (fn, ms) => {
		const handle = setTimeout(fn, ms);
		handle.unref?.();
		return handle;
	},
	clearTimeout: (handle) => clearTimeout(handle),
	random: () => Math.random(),
};

const MAX_ACTIVE_SCHEDULES = 32;
const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_CRON_JITTER_MS = 15_000;
const ID_RE = /^[A-Za-z0-9_-]{1,48}$/;

interface InternalEntry {
	id: string;
	kind: "timer" | "cron";
	prompt: string;
	durationSeconds?: number;
	cronExpression?: string;
	parsedCron?: ParsedCron;
	maxIterations?: number;
	exactTiming: boolean;
	cancelOnActivity: boolean;
	createdAt: number;
	nextFireAt: number;
	fireCount: number;
	timer: ReturnType<typeof setTimeout> | null;
}

const entries = new Map<string, InternalEntry>();
let nextAutoId = 1;
let clock: SchedulerClock = DEFAULT_CLOCK;
let fireListener: ((event: ScheduleFireEvent) => void) | null = null;
let changeListener: (() => void) | null = null;

function parseFieldValue(raw: string, min: number, max: number, normalizeSeven = false): number | null {
	if (!/^\d+$/.test(raw)) return null;
	const n = Number.parseInt(raw, 10);
	const upper = normalizeSeven ? Math.max(max, 7) : max;
	if (!Number.isInteger(n) || n < min || n > upper) return null;
	return normalizeSeven && n === 7 ? 0 : n;
}

function parseCronField(
	field: string,
	min: number,
	max: number,
	normalizeSeven = false,
): { values: Set<number>; restricted: boolean } | null {
	if (!field) return null;
	const values = new Set<number>();
	const parts = field.split(",");
	for (const part of parts) {
		if (!part) return null;
		const slashParts = part.split("/");
		if (slashParts.length > 2) return null;
		const [rangeRaw, stepRaw] = slashParts;
		let step = 1;
		if (stepRaw !== undefined) {
			if (!/^\d+$/.test(stepRaw)) return null;
			step = Number.parseInt(stepRaw, 10);
			if (!Number.isInteger(step) || step < 1 || step > max - min + 1) return null;
		}
		if (rangeRaw === "*") {
			for (let v = min; v <= max; v += step) values.add(v);
			continue;
		}
		const dashParts = rangeRaw!.split("-");
		if (dashParts.length === 1) {
			const v = parseFieldValue(dashParts[0]!, min, max, normalizeSeven);
			if (v === null) return null;
			if (stepRaw !== undefined) {
				// Standard cron: "n/s" starts at n up to max in increments of s.
				for (let cur = v; cur <= max; cur += step) values.add(normalizeSeven && cur === 7 ? 0 : cur);
			} else {
				values.add(v);
			}
			continue;
		}
		if (dashParts.length !== 2) return null;
		const start = parseFieldValue(dashParts[0]!, min, max, false);
		const end = parseFieldValue(dashParts[1]!, min, max, false);
		const upper = normalizeSeven ? Math.max(max, 7) : max;
		if (start === null || end === null || start < min || end > upper || start > end) {
			return null;
		}
		for (let v = start; v <= end; v += step) {
			values.add(normalizeSeven && v === 7 ? 0 : v);
		}
	}
	if (values.size === 0) return null;
	return { values, restricted: field !== "*" };
}

/** Parse a standard 5-field POSIX cron expression (min hour dom month dow). */
export function parseCronExpression(expr: string): ParsedCron | null {
	const trimmed = expr.trim();
	const fields = trimmed.split(/\s+/);
	if (fields.length !== 5) return null;
	const minF = parseCronField(fields[0]!, 0, 59);
	const hourF = parseCronField(fields[1]!, 0, 23);
	const domF = parseCronField(fields[2]!, 1, 31);
	const monF = parseCronField(fields[3]!, 1, 12);
	const dowF = parseCronField(fields[4]!, 0, 6, true);
	if (!minF || !hourF || !domF || !monF || !dowF) return null;
	return {
		expr: fields.join(" "),
		minutes: minF.values,
		hours: hourF.values,
		doms: domF.values,
		months: monF.values,
		dows: dowF.values,
		domRestricted: domF.restricted,
		dowRestricted: dowF.restricted,
	};
}

function dayMatches(parsed: ParsedCron, dom: number, dow: number): boolean {
	const domOk = parsed.doms.has(dom);
	const dowOk = parsed.dows.has(dow);
	if (parsed.domRestricted && parsed.dowRestricted) return domOk || dowOk;
	return domOk && dowOk;
}

/**
 * Compute the next local wall-clock Date strictly after `afterDate` matching
 * `parsed`. Returns null if no date matches within 4 years (e.g. Feb 31).
 */
export function nextCronDate(parsed: ParsedCron, afterDate: Date): Date | null {
	const candidate = new Date(afterDate.getTime());
	candidate.setSeconds(0, 0);
	candidate.setMinutes(candidate.getMinutes() + 1);
	const maxYear = afterDate.getFullYear() + 4;

	while (candidate.getFullYear() <= maxYear) {
		const month = candidate.getMonth() + 1;
		if (!parsed.months.has(month)) {
			candidate.setMonth(candidate.getMonth() + 1, 1);
			candidate.setHours(0, 0, 0, 0);
			continue;
		}
		if (!dayMatches(parsed, candidate.getDate(), candidate.getDay())) {
			candidate.setDate(candidate.getDate() + 1);
			candidate.setHours(0, 0, 0, 0);
			continue;
		}
		if (!parsed.hours.has(candidate.getHours())) {
			candidate.setHours(candidate.getHours() + 1, 0, 0, 0);
			continue;
		}
		if (!parsed.minutes.has(candidate.getMinutes())) {
			candidate.setMinutes(candidate.getMinutes() + 1, 0, 0);
			continue;
		}
		return candidate;
	}
	return null;
}

function computeCronJitterMs(parsed: ParsedCron, fireAt: Date): number {
	const nextAfter = nextCronDate(parsed, fireAt);
	const intervalMs = nextAfter ? Math.max(60_000, nextAfter.getTime() - fireAt.getTime()) : 60_000;
	const cap = Math.min(MAX_CRON_JITTER_MS, Math.floor(intervalMs * 0.1));
	if (cap <= 0) return 0;
	return Math.floor(clock.random() * cap);
}

function toSnapshot(entry: InternalEntry): SessionScheduleSnapshot {
	return {
		id: entry.id,
		kind: entry.kind,
		prompt: entry.prompt,
		durationSeconds: entry.durationSeconds,
		cronExpression: entry.cronExpression,
		maxIterations: entry.maxIterations,
		exactTiming: entry.exactTiming,
		cancelOnActivity: entry.cancelOnActivity,
		createdAt: entry.createdAt,
		nextFireAt: entry.nextFireAt,
		fireCount: entry.fireCount,
	};
}

function emitChange(): void {
	try {
		changeListener?.();
	} catch {
		// Never let a UI render callback break scheduler state transitions.
	}
}

function armEntryTimer(entry: InternalEntry): void {
	if (entry.timer !== null) {
		clock.clearTimeout(entry.timer);
		entry.timer = null;
	}
	const remaining = Math.max(0, entry.nextFireAt - clock.now());
	const chunk = Math.min(remaining, MAX_TIMEOUT_MS);
	entry.timer = clock.setTimeout(() => {
		entry.timer = null;
		const live = entries.get(entry.id);
		if (!live || live !== entry) return;
		if (entry.nextFireAt - clock.now() > 50) {
			armEntryTimer(entry);
			return;
		}
		onEntryDue(entry);
	}, chunk);
}

function onEntryDue(entry: InternalEntry): void {
	const firedAt = clock.now();
	entry.fireCount += 1;

	let completed = entry.kind === "timer";
	if (!completed && entry.maxIterations !== undefined && entry.fireCount >= entry.maxIterations) {
		completed = true;
	}

	let nextFireAt: number | null = null;
	if (!completed && entry.parsedCron) {
		const nextDate = nextCronDate(entry.parsedCron, new Date(firedAt));
		if (!nextDate) {
			completed = true;
		} else {
			const jitter = entry.exactTiming ? 0 : computeCronJitterMs(entry.parsedCron, nextDate);
			nextFireAt = nextDate.getTime() + jitter;
			entry.nextFireAt = nextFireAt;
			armEntryTimer(entry);
		}
	}

	if (completed) {
		if (entry.timer !== null) {
			clock.clearTimeout(entry.timer);
			entry.timer = null;
		}
		entries.delete(entry.id);
	}

	emitChange();

	const event: ScheduleFireEvent = {
		id: entry.id,
		kind: entry.kind,
		prompt: entry.prompt,
		cronExpression: entry.cronExpression,
		durationSeconds: entry.durationSeconds,
		fireCount: entry.fireCount,
		maxIterations: entry.maxIterations,
		completed,
		firedAt,
		nextFireAt,
	};
	try {
		fireListener?.(event);
	} catch {
		// Isolate listener errors so subsequent schedules keep running.
	}
}

export function setScheduleFireListener(
	listener: ((event: ScheduleFireEvent) => void) | null,
): void {
	fireListener = listener;
}

export function hasScheduleFireListener(): boolean {
	return fireListener !== null;
}

export function setScheduleChangeListener(listener: (() => void) | null): void {
	changeListener = listener;
}

/** Test-only hook to inject deterministic time/timers. Pass null to restore defaults. */
export function setSchedulerClockForTesting(custom: Partial<SchedulerClock> | null): void {
	clock = custom ? { ...DEFAULT_CLOCK, ...custom } : DEFAULT_CLOCK;
}

export function createSessionSchedule(
	input: CreateScheduleInput,
): { ok: true; schedule: SessionScheduleSnapshot } | { ok: false; error: string } {
	if (entries.size >= MAX_ACTIVE_SCHEDULES) {
		return {
			ok: false,
			error: `Too many active session schedules (limit ${MAX_ACTIVE_SCHEDULES}). Cancel unused schedules first.`,
		};
	}

	const hasDuration = input.durationSeconds !== undefined;
	const hasCron = input.cronExpression !== undefined && input.cronExpression.trim().length > 0;
	if (hasDuration === hasCron) {
		return {
			ok: false,
			error: "Specify exactly one of durationSeconds (one-shot timer) or cronExpression (5-field cron).",
		};
	}

	let id = input.id?.trim() ?? "";
	if (id) {
		if (!ID_RE.test(id) || id.toLowerCase() === "all") {
			return {
				ok: false,
				error: 'id must be 1-48 letters, digits, "-" or "_", and cannot be "all".',
			};
		}
		if (entries.has(id)) {
			return {
				ok: false,
				error: `An active schedule with id "${id}" already exists. Cancel it first or choose another id.`,
			};
		}
	} else {
		do {
			id = `sched-${nextAutoId++}`;
		} while (entries.has(id));
	}

	const nowMs = clock.now();

	if (hasDuration) {
		const rawSec = input.durationSeconds!;
		if (typeof rawSec !== "number" || !Number.isFinite(rawSec) || rawSec < 1 || rawSec > 86_400) {
			return { ok: false, error: "durationSeconds must be a number between 1 and 86400 (24 hours)." };
		}
		const durationSeconds = Math.round(rawSec);
		const entry: InternalEntry = {
			id,
			kind: "timer",
			prompt: input.prompt,
			durationSeconds,
			exactTiming: true,
			cancelOnActivity: input.cancelOnActivity === true,
			createdAt: nowMs,
			nextFireAt: nowMs + durationSeconds * 1000,
			fireCount: 0,
			timer: null,
		};
		entries.set(id, entry);
		armEntryTimer(entry);
		emitChange();
		return { ok: true, schedule: toSnapshot(entry) };
	}

	const parsed = parseCronExpression(input.cronExpression!);
	if (!parsed) {
		return {
			ok: false,
			error: `Invalid 5-field cronExpression "${input.cronExpression}". Expected "min hour dom month dow" (e.g. "*/5 * * * *").`,
		};
	}
	const nextDate = nextCronDate(parsed, new Date(nowMs));
	if (!nextDate) {
		return {
			ok: false,
			error: `cronExpression "${parsed.expr}" matches no valid calendar date.`,
		};
	}
	let maxIterations: number | undefined;
	if (input.maxIterations !== undefined) {
		if (
			typeof input.maxIterations !== "number" ||
			!Number.isInteger(input.maxIterations) ||
			input.maxIterations < 1 ||
			input.maxIterations > 10_000
		) {
			return { ok: false, error: "maxIterations must be an integer between 1 and 10000." };
		}
		maxIterations = input.maxIterations;
	}
	const exactTiming = input.exactTiming === true;
	const jitter = exactTiming ? 0 : computeCronJitterMs(parsed, nextDate);
	const entry: InternalEntry = {
		id,
		kind: "cron",
		prompt: input.prompt,
		cronExpression: parsed.expr,
		parsedCron: parsed,
		maxIterations,
		exactTiming,
		cancelOnActivity: false,
		createdAt: nowMs,
		nextFireAt: nextDate.getTime() + jitter,
		fireCount: 0,
		timer: null,
	};
	entries.set(id, entry);
	armEntryTimer(entry);
	emitChange();
	return { ok: true, schedule: toSnapshot(entry) };
}

export function listSessionSchedules(): SessionScheduleSnapshot[] {
	return [...entries.values()]
		.sort((a, b) => a.nextFireAt - b.nextFireAt || a.createdAt - b.createdAt)
		.map(toSnapshot);
}

export function cancelSessionSchedule(id: string): SessionScheduleSnapshot | null {
	const entry = entries.get(id);
	if (!entry) return null;
	if (entry.timer !== null) {
		clock.clearTimeout(entry.timer);
		entry.timer = null;
	}
	entries.delete(id);
	emitChange();
	return toSnapshot(entry);
}

export function clearAllSchedules(): number {
	const count = entries.size;
	for (const entry of entries.values()) {
		if (entry.timer !== null) {
			clock.clearTimeout(entry.timer);
			entry.timer = null;
		}
	}
	entries.clear();
	if (count > 0) emitChange();
	return count;
}

/**
 * Cancel active one-shot timers that opted into `cancelOnActivity: true` when a
 * user, peer, or background message arrives before the timer fires.
 */
export function notifySessionActivity(_source: ScheduleActivitySource): SessionScheduleSnapshot[] {
	const cancelled: SessionScheduleSnapshot[] = [];
	for (const entry of [...entries.values()]) {
		if (entry.kind === "timer" && entry.cancelOnActivity) {
			if (entry.timer !== null) {
				clock.clearTimeout(entry.timer);
				entry.timer = null;
			}
			entries.delete(entry.id);
			cancelled.push(toSnapshot(entry));
		}
	}
	if (cancelled.length > 0) emitChange();
	return cancelled;
}

export function formatLocalClock(tsMs: number): string {
	const d = new Date(tsMs);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function formatRelativeDuration(ms: number): string {
	const sec = Math.max(0, Math.round(ms / 1000));
	if (sec < 60) return `${sec}s`;
	if (sec < 3600) {
		const m = Math.floor(sec / 60);
		const s = sec % 60;
		return s === 0 ? `${m}m` : `${m}m${s}s`;
	}
	const h = Math.floor(sec / 3600);
	const m = Math.floor((sec % 3600) / 60);
	return m === 0 ? `${h}h` : `${h}h${m}m`;
}

export function formatScheduleFireReminder(event: ScheduleFireEvent): string {
	const runTag =
		event.kind === "cron"
			? event.maxIterations !== undefined
				? `run ${event.fireCount}/${event.maxIterations}`
				: `run #${event.fireCount}`
			: "one-shot";
	const nextLine = event.completed
		? "Status: completed (removed)."
		: `Next fire: ${event.nextFireAt !== null ? formatLocalClock(event.nextFireAt) : "pending"} (${event.cronExpression}). Call Schedule({ action: "cancel", id: "${event.id}" }) when monitoring is done.`;
	return (
		`<system-reminder>Scheduled ${event.kind} "${event.id}" fired (${runTag}). ${nextLine}\n\n` +
		`Prompt:\n${event.prompt}</system-reminder>`
	);
}
