import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import {
	buildScheduleBadge,
	countPersistentCrons,
	hasLiveSchedule,
	invalidatePersistentCronCache,
	scheduleBadgeParts,
	scheduleGlyphBlinkPhase,
} from "./schedule-badge.ts";
import {
	clearAllSchedules,
	createSessionSchedule,
	setScheduleFireListener,
} from "./session-scheduler.ts";
import { clearWakeup, scheduleWakeup } from "./wakeup-store.ts";

test("badge reflects session schedules and pending loop wakeups, then clears", () => {
	setScheduleFireListener(() => {});
	clearAllSchedules();
	clearWakeup();
	invalidatePersistentCronCache();

	// Only persistent crons (if any exist on this host) can show without session state.
	const cronCount = countPersistentCrons();
	const base = buildScheduleBadge();
	if (cronCount === 0) expect(base).toBeUndefined();
	else {
		expect(base).toBeDefined();
		expect(scheduleBadgeParts().cron).toContain(cronCount === 1 ? "cron" : `${cronCount} crons`);
	}

	createSessionSchedule({ id: "badge-test", durationSeconds: 300, prompt: "check build status" });
	const withSched = scheduleBadgeParts();
	expect(withSched.session).toMatch(/^in \d+m(?:\s\d{2}s)? @\d{2}:\d{2} · check build status$/);
	// With a host cron present the badge collapses to the multi-item summary
	// ("N scheds · … (label)"), so the raw prompt only lives in parts.session.
	const withSchedBadge = buildScheduleBadge();
	expect(withSchedBadge).toBeDefined();
	if (cronCount === 0) expect(withSchedBadge).toContain("check build status");
	else expect(withSchedBadge).toMatch(/^\d+ scheds · /);

	scheduleWakeup({ delayMs: 120_000, prompt: "continue", reason: "watching CI" });
	const withWakeup = scheduleBadgeParts();
	expect(withWakeup.wakeup).toMatch(/^wakeup in \d+m(?:\s\d{2}s)? · watching CI$/);
	expect(buildScheduleBadge()).toContain("in ");

	clearWakeup();
	clearAllSchedules();
	const cleared = buildScheduleBadge();
	expect(scheduleBadgeParts().session).toBeUndefined();
	expect(scheduleBadgeParts().wakeup).toBeUndefined();
	if (cronCount === 0) expect(cleared).toBeUndefined();
	else {
		expect(cleared).toBeDefined();
		expect(scheduleBadgeParts().cron).toBeDefined();
	}
});

test("persistent cron count matches the installed launchd agents on macOS", () => {
	invalidatePersistentCronCache();
	const count = countPersistentCrons(Date.now());
	expect(Number.isInteger(count)).toBe(true);
	expect(count).toBeGreaterThanOrEqual(0);
	if (platform() === "darwin") {
		const dir = join(homedir(), "Library", "LaunchAgents");
		let expected = 0;
		try {
			expected = readdirSync(dir).filter(
				(f) =>
					(f.startsWith("com.nakata.cron.") || f.startsWith("com.svelka.cron.")) &&
					f.endsWith(".plist"),
			).length;
		} catch {
			expected = 0;
		}
		expect(count).toBe(expected);
	}
});

test("hasLiveSchedule tracks in-session timers and pending wakeups, not persistent crons", () => {
	clearAllSchedules();
	clearWakeup();
	expect(hasLiveSchedule()).toBe(false);

	createSessionSchedule({ id: "live-test", durationSeconds: 300, prompt: "check" });
	expect(hasLiveSchedule()).toBe(true);

	clearAllSchedules();
	scheduleWakeup({ delayMs: 60_000, prompt: "continue", reason: "waiting" });
	expect(hasLiveSchedule()).toBe(true);

	clearWakeup();
	expect(hasLiveSchedule()).toBe(false);
});

test("scheduleGlyphBlinkPhase alternates on 600ms half-cycles", () => {
	expect(scheduleGlyphBlinkPhase(0)).toBe(0);
	expect(scheduleGlyphBlinkPhase(599)).toBe(0);
	expect(scheduleGlyphBlinkPhase(600)).toBe(1);
	expect(scheduleGlyphBlinkPhase(1199)).toBe(1);
	expect(scheduleGlyphBlinkPhase(1200)).toBe(0);
});
