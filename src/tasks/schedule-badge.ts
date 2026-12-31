// Unified footer badge for every scheduled-work source a live session can hold:
//   - in-session Schedule timers / 5-field crons (session-scheduler)
//   - active /loop runs & pending ScheduleWakeup delays (wakeup-store + loop mirror)
//   - persistent CronCreate jobs (launchd plists on macOS, crontab lines on Linux)
//   - one-shot /schedule jobs & ScheduleTask routines
//
// The view layer calls buildScheduleBadge() on every frame, so the persistent
// OS scan is cached inside schedule-summary.ts; CronCreate, CronDelete, and
// /schedule invalidate the cache when they mutate the job set.

import {
	compactPromptText,
	countPersistentCronJobs,
	formatCountdown,
	formatInCountdown,
	invalidateScheduleSummaryCache,
	isForegroundSchedule,
	listAllScheduledItems,
	listAllScheduledItemsInternal,
	peekActiveLoop,
	type ScheduledItemSnapshot,
} from "./schedule-summary.ts";
import { listSessionSchedules } from "./session-scheduler.ts";
import { peekWakeup } from "./wakeup-store.ts";

/** Drop the cached persistent-cron count & metadata (call after create/delete). */
export function invalidatePersistentCronCache(): void {
	invalidateScheduleSummaryCache();
}

/** Count persistent CronCreate jobs (cached for 5s). */
export function countPersistentCrons(now: number = Date.now()): number {
	return countPersistentCronJobs(now);
}

export interface ScheduleBadgeParts {
	session?: string;
	wakeup?: string;
	cron?: string;
	loop?: string;
	oneshot?: string;
	task?: string;
}

function formatSingleItemBadge(item: ScheduledItemSnapshot): string {
	const time = formatInCountdown(item.remainingMs, item.remainingText);
	const isGenericId = /^(?:sched-\d+|loop|wakeup|once-\d+)$/.test(item.title);
	const subject = isGenericId
		? compactPromptText(item.prompt, 24)
		: `${item.title}: ${compactPromptText(item.prompt, 18)}`;
	if (item.source === "cron") {
		return `${item.cadence} · ${time} · ${subject}`;
	}
	return `${time} · ${subject}`;
}

/** Individually formatted badges for the active schedule sources. */
export function scheduleBadgeParts(now: number = Date.now()): ScheduleBadgeParts {
	const parts: ScheduleBadgeParts = {};
	const all = listAllScheduledItems(now);

	const sessions = all.filter((i) => i.source === "session");
	if (sessions.length > 0) {
		const first = sessions[0]!;
		const clock = first.clockText ? ` @${first.clockText.slice(0, 5)}` : "";
		const rem = formatInCountdown(first.remainingMs, first.remainingText);
		const snippet = compactPromptText(first.prompt, 22);
		parts.session =
			sessions.length === 1
				? `${rem}${clock} · ${snippet}`
				: `${sessions.length} scheds · ${rem}${clock} · ${snippet}`;
	}

	const wakeups = all.filter((i) => i.source === "wakeup");
	if (wakeups.length > 0) {
		const w = wakeups[0]!;
		const rem = formatInCountdown(w.remainingMs, w.remainingText);
		parts.wakeup = `wakeup ${rem} · ${compactPromptText(w.title || w.prompt, 20)}`;
	}

	const loops = all.filter((i) => i.source === "loop");
	if (loops.length > 0) {
		const l = loops[0]!;
		const rem = l.remainingMs !== null ? formatInCountdown(l.remainingMs, l.remainingText) : l.cadence;
		parts.loop = `loop ${rem} · ${compactPromptText(l.prompt, 20)}`;
	}

	const crons = all.filter((i) => i.source === "cron");
	if (crons.length > 0) {
		const first = crons[0]!;
		const rem = first.remainingMs !== null ? formatInCountdown(first.remainingMs, first.remainingText) : first.cadence;
		parts.cron =
			crons.length === 1
				? `cron ${rem} · ${first.title}: ${compactPromptText(first.prompt, 18)}`
				: `${crons.length} crons · ${rem} · ${first.title}`;
	}

	const oneshots = all.filter((i) => i.source === "oneshot");
	if (oneshots.length > 0) {
		const first = oneshots[0]!;
		const rem = formatInCountdown(first.remainingMs, first.remainingText);
		parts.oneshot =
			oneshots.length === 1
				? `once ${rem} · ${compactPromptText(first.prompt, 20)}`
				: `${oneshots.length} once · ${rem}`;
	}

	const tasks = all.filter((i) => i.source === "task");
	if (tasks.length > 0) {
		const first = tasks[0]!;
		const rem = first.remainingMs !== null ? formatInCountdown(first.remainingMs, first.remainingText) : first.cadence;
		parts.task =
			tasks.length === 1
				? `task ${rem} · ${first.title}`
				: `${tasks.length} tasks · ${rem}`;
	}

	return parts;
}

function formatDistantCounts(crons: number, oneshots: number, tasks: number): string {
	const parts: string[] = [];
	if (crons > 0) parts.push(crons === 1 ? "1 cron" : `${crons} crons`);
	if (oneshots > 0) parts.push(`${oneshots} once`);
	if (tasks > 0) parts.push(tasks === 1 ? "1 task" : `${tasks} tasks`);
	return parts.join(" · ");
}

/** Pure formatter for the footer schedule badge from an already-collected item list. */
export function formatScheduleBadge(items: readonly ScheduledItemSnapshot[]): string | undefined {
	if (items.length === 0) return undefined;

	let fgCount = 0;
	let firstFg: ScheduledItemSnapshot | undefined;
	let distantCrons = 0;
	let distantOneshots = 0;
	let distantTasks = 0;
	for (let i = 0; i < items.length; i++) {
		const item = items[i]!;
		if (isForegroundSchedule(item)) {
			if (fgCount === 0) firstFg = item;
			fgCount++;
		} else if (item.source === "cron") {
			distantCrons++;
		} else if (item.source === "oneshot") {
			distantOneshots++;
		} else if (item.source === "task") {
			distantTasks++;
		}
	}
	const distantBadge = formatDistantCounts(distantCrons, distantOneshots, distantTasks);

	if (fgCount === 0 || !firstFg) {
		return distantBadge || undefined;
	}

	const primary =
		fgCount === 1
			? formatSingleItemBadge(firstFg)
			: (() => {
					const rem = formatInCountdown(firstFg.remainingMs, firstFg.remainingText);
					const label = compactPromptText(
						/^(?:sched-\d+|loop|wakeup|once-\d+)$/.test(firstFg.title)
							? firstFg.prompt
							: firstFg.title,
						18,
					);
					return `${fgCount} scheds · ${rem} (${label})`;
				})();

	return distantBadge ? `${primary} · ${distantBadge}` : primary;
}

/** One compact footer badge string, or undefined when nothing is scheduled. */
export function buildScheduleBadge(now?: number): string | undefined {
	return formatScheduleBadge(listAllScheduledItemsInternal(now, false));
}

/**
 * True when any in-session Schedule timer/cron, active /loop, or pending
 * /loop wakeup is live. Drives the footer glyph blink pulse so an idle-looking
 * session is visibly waiting on a timer. Persistent CronCreate jobs are NOT
 * included here (so they don't blink forever).
 */
export function hasLiveSchedule(): boolean {
	const loop = peekActiveLoop();
	return (
		listSessionSchedules().length > 0 ||
		peekWakeup() !== null ||
		Boolean(loop && !loop.autonomous && loop.intervalMs !== null)
	);
}

/** Pure refresh-interval selector for schedule countdown rendering. */
export function computeScheduleRefreshIntervalMs(
	items: readonly ScheduledItemSnapshot[],
	live: boolean,
): number | null {
	if (live) return 300;
	if (items.some(isForegroundSchedule)) return 1_000;
	return null;
}

/**
 * Recommended refresh interval (ms) to keep countdown timers live in the TUI
 * without burning CPU when only distant persistent crons exist:
 *   - 300ms when an in-session schedule/loop/wakeup is active (glyph blink + 1s countdown)
 *   - 1000ms when an imminent persistent cron/one-shot/task fires within 60 minutes
 *   - null when nothing is scheduled or only distant (>60m) persistent crons exist
 */
export function scheduleRefreshIntervalMs(now?: number): number | null {
	return computeScheduleRefreshIntervalMs(listAllScheduledItemsInternal(now, false), hasLiveSchedule());
}

/** Re-export countdown helper for callers formatting live timers. */
export { formatCountdown };

/**
 * Blink phase for the schedule glyph: 0 = bright (on), 1 = dim (off).
 * 1200ms full period keeps the ticker at the idle ANIMATION_TICK_MS cadence
 * (300ms) cheap while still reading as a pulse.
 */
export function scheduleGlyphBlinkPhase(now: number = Date.now()): 0 | 1 {
	return (Math.floor(now / 600) % 2) as 0 | 1;
}
