// Five-field cron (minute hour day-of-month month day-of-week) for bot routines.
// Supports *, lists (1,15), ranges (1-5), steps (*/15, 0-30/10) and 7 as Sunday.
// Day-of-month and day-of-week follow classic cron: when both are restricted a
// time matches if EITHER matches. Evaluated in the machine's local time zone.

export interface Cron {
	minute: Set<number>;
	hour: Set<number>;
	dom: Set<number>;
	month: Set<number>;
	dow: Set<number>;
	domStar: boolean;
	dowStar: boolean;
}

const FIELDS: [name: string, min: number, max: number][] = [
	["minute", 0, 59],
	["hour", 0, 23],
	["day of month", 1, 31],
	["month", 1, 12],
	["day of week", 0, 7],
];

function parseField(text: string, [name, min, max]: [string, number, number]): Set<number> {
	const out = new Set<number>();
	for (const part of text.split(",")) {
		const m = part.match(/^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/);
		if (!m) throw new Error(`bad ${name}: ${part}`);
		const step = m[4] ? Number(m[4]) : 1;
		let lo = min;
		let hi = max;
		if (m[1] !== "*") {
			lo = Number(m[2]);
			hi = m[3] !== undefined ? Number(m[3]) : m[4] ? max : lo;
		}
		if (step < 1 || lo < min || hi > max || lo > hi) throw new Error(`bad ${name}: ${part}`);
		for (let v = lo; v <= hi; v += step) out.add(name === "day of week" && v === 7 ? 0 : v);
	}
	return out;
}

export function parseCron(expr: string): Cron {
	const parts = expr.trim().split(/\s+/);
	if (parts.length !== 5) throw new Error("a schedule needs 5 fields: minute hour day month weekday");
	const [minute, hour, dom, month, dow] = parts.map((p, i) => parseField(p, FIELDS[i]!));
	return { minute: minute!, hour: hour!, dom: dom!, month: month!, dow: dow!, domStar: parts[2] === "*", dowStar: parts[4] === "*" };
}

export function cronError(expr: string): string | null {
	try {
		parseCron(expr);
		return null;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

export function cronMatches(cron: Cron, date: Date): boolean {
	if (!cron.minute.has(date.getMinutes()) || !cron.hour.has(date.getHours()) || !cron.month.has(date.getMonth() + 1)) return false;
	const dom = cron.dom.has(date.getDate());
	const dow = cron.dow.has(date.getDay());
	if (cron.domStar || cron.dowStar) return dom && dow;
	return dom || dow;
}

const MINUTE = 60_000;
// Far enough back for a weekly routine missed across a long trip; bounded so a
// never-matching expression ("0 0 31 2 *") cannot spin.
const SCAN_LIMIT_MINUTES = 60 * 24 * 35;

function floorMinute(ms: number): number {
	return Math.floor(ms / MINUTE) * MINUTE;
}

/** Every scheduled time t with after < t <= until, oldest first (capped). */
export function occurrencesBetween(cron: Cron, after: Date, until: Date, cap = 1000): Date[] {
	const out: Date[] = [];
	const start = Math.max(floorMinute(after.getTime()) + MINUTE, floorMinute(until.getTime()) - SCAN_LIMIT_MINUTES * MINUTE);
	for (let t = start; t <= until.getTime() && out.length < cap; t += MINUTE) {
		const d = new Date(t);
		if (cronMatches(cron, d)) out.push(d);
	}
	return out;
}

/** The next scheduled time strictly after `from`, or null within the scan window. */
export function nextOccurrence(cron: Cron, from: Date): Date | null {
	const start = floorMinute(from.getTime()) + MINUTE;
	for (let i = 0; i < SCAN_LIMIT_MINUTES; i++) {
		const d = new Date(start + i * MINUTE);
		if (cronMatches(cron, d)) return d;
	}
	return null;
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const pad = (n: number) => String(n).padStart(2, "0");

/** A short human reading for the common shapes; the raw expression otherwise. */
export function describeCron(expr: string): string {
	const parts = expr.trim().split(/\s+/);
	if (parts.length !== 5 || cronError(expr)) return expr;
	const [min, hour, dom, month, dow] = parts as [string, string, string, string, string];
	const step = min.match(/^\*\/(\d+)$/);
	if (step && hour === "*" && dom === "*" && month === "*" && dow === "*") return `every ${step[1]} min`;
	if (/^\d+$/.test(min) && hour === "*" && dom === "*" && month === "*" && dow === "*") return `hourly at :${pad(Number(min))}`;
	if (!/^\d+$/.test(min) || !/^\d+$/.test(hour) || month !== "*") return expr;
	const at = `${pad(Number(hour))}:${pad(Number(min))}`;
	if (dom === "*" && dow === "*") return `daily ${at}`;
	if (dom === "*" && dow === "1-5") return `weekdays ${at}`;
	if (dom === "*" && /^[0-7](,[0-7])*$/.test(dow)) return `${dow.split(",").map((d) => DAYS[Number(d) % 7]).join(", ")} ${at}`;
	if (/^\d+$/.test(dom) && dow === "*") return `monthly on day ${dom} ${at}`;
	return expr;
}
