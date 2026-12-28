import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import {
	buildScheduleBadge,
	countPersistentCrons,
	invalidatePersistentCronCache,
	scheduleBadgeParts,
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
	else expect(base).toContain(cronCount === 1 ? "1 cron" : `${cronCount} crons`);

	createSessionSchedule({ id: "badge-test", durationSeconds: 300, prompt: "check" });
	const withSched = scheduleBadgeParts();
	expect(withSched.session).toMatch(/^1 sched @\d{2}:\d{2}$/);
	expect(buildScheduleBadge()).toContain(withSched.session);

	scheduleWakeup({ delayMs: 120_000, prompt: "continue", reason: "watching CI" });
	const withWakeup = scheduleBadgeParts();
	expect(withWakeup.wakeup).toMatch(/^wakeup /);
	expect(buildScheduleBadge()).toContain("wakeup");

	clearWakeup();
	clearAllSchedules();
	const cleared = buildScheduleBadge();
	expect(scheduleBadgeParts().session).toBeUndefined();
	expect(scheduleBadgeParts().wakeup).toBeUndefined();
	if (cronCount === 0) expect(cleared).toBeUndefined();
	else expect(cleared).toContain("cron");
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
