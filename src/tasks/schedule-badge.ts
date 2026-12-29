// Unified footer badge for every scheduled-work source a live session can hold:
//   - in-session Schedule timers / 5-field crons (session-scheduler)
//   - a pending ScheduleWakeup loop delay (wakeup-store)
//   - persistent CronCreate jobs (launchd plists on macOS, crontab lines on Linux)
//
// The view layer calls buildScheduleBadge() on every frame, so the persistent
// cron scan (filesystem / subprocess) is cached; CronCreate and CronDelete
// invalidate the cache when they mutate the job set.

import { readdirSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
	formatLocalClock,
	formatRelativeDuration,
	listSessionSchedules,
} from "./session-scheduler.ts";
import { peekWakeup } from "./wakeup-store.ts";

const CRON_PREFIX = "com.nakata.cron.";
const LEGACY_CRON_PREFIX = "com.svelka.cron.";
const CRON_SCAN_TTL_MS = 5_000;

let cachedCron: { at: number; count: number } | null = null;

/** Drop the cached persistent-cron count (call after CronCreate/CronDelete). */
export function invalidatePersistentCronCache(): void {
	cachedCron = null;
}

function scanPersistentCrons(): number {
	if (platform() === "darwin") {
		try {
			const dir = join(homedir(), "Library", "LaunchAgents");
			return readdirSync(dir).filter(
				(f) =>
					(f.startsWith(CRON_PREFIX) || f.startsWith(LEGACY_CRON_PREFIX)) &&
					f.endsWith(".plist"),
			).length;
		} catch {
			return 0;
		}
	}
	try {
		const res = spawnSync("crontab", ["-l"], { encoding: "utf8", timeout: 2_000 });
		if (res.status !== 0) return 0;
		return (res.stdout ?? "")
			.split("\n")
			.filter((l) => l.includes(".nakata/cron-") || l.includes(".svelka/cron-")).length;
	} catch {
		return 0;
	}
}

/** Count persistent CronCreate jobs (cached for CRON_SCAN_TTL_MS). */
export function countPersistentCrons(now: number = Date.now()): number {
	if (cachedCron && now >= cachedCron.at && now - cachedCron.at < CRON_SCAN_TTL_MS) {
		return cachedCron.count;
	}
	const count = scanPersistentCrons();
	cachedCron = { at: now, count };
	return count;
}

export interface ScheduleBadgeParts {
	session?: string;
	wakeup?: string;
	cron?: string;
}

/** Individually formatted badges for the active schedule sources. */
export function scheduleBadgeParts(now: number = Date.now()): ScheduleBadgeParts {
	const parts: ScheduleBadgeParts = {};
	const scheds = listSessionSchedules();
	if (scheds.length > 0) {
		const nextAt = formatLocalClock(scheds[0]!.nextFireAt).slice(0, 5);
		parts.session =
			scheds.length === 1 ? `1 sched @${nextAt}` : `${scheds.length} scheds @${nextAt}`;
	}
	const wakeup = peekWakeup();
	if (wakeup) {
		const remaining = wakeup.delayMs - (now - wakeup.scheduledAt);
		parts.wakeup =
			remaining > 0 ? `wakeup ${formatRelativeDuration(remaining)}` : "wakeup due";
	}
	const crons = countPersistentCrons(now);
	if (crons > 0) parts.cron = crons === 1 ? "1 cron" : `${crons} crons`;
	return parts;
}

/** One compact footer badge string, or undefined when nothing is scheduled. */
export function buildScheduleBadge(now: number = Date.now()): string | undefined {
	const { session, wakeup, cron } = scheduleBadgeParts(now);
	const joined = [session, wakeup, cron].filter(Boolean).join(" · ");
	return joined || undefined;
}

/**
 * True when any in-session Schedule timer/cron or pending /loop wakeup is
 * live. Drives the animation clock: while a schedule is active the footer
 * glyph blinks so an idle-looking session is visibly waiting on a timer.
 * Persistent CronCreate jobs are NOT included (they may outlive the session
 * and would pin the ticker forever).
 */
export function hasLiveSchedule(): boolean {
	return listSessionSchedules().length > 0 || peekWakeup() !== null;
}

/**
 * Blink phase for the schedule glyph: 0 = bright (on), 1 = dim (off).
 * 1200ms full period keeps the ticker at the idle ANIMATION_TICK_MS cadence
 * (300ms) cheap while still reading as a pulse.
 */
export function scheduleGlyphBlinkPhase(now: number = Date.now()): 0 | 1 {
	return (Math.floor(now / 600) % 2) as 0 | 1;
}
