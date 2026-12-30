import { afterEach, describe, expect, test } from "bun:test";
import { buildPlist, cronHeadlessArgs, cronToLaunchdSchedule } from "../tools/cron-create.ts";
import {
	cancelScheduledItem,
	compactPromptText,
	extractPlistPrompt,
	formatCountdown,
	formatScheduleCadence,
	listAllScheduledItems,
	nextPlistRunDate,
	plistEnvString,
	renderUnifiedScheduleList,
	setActiveLoopSnapshot,
} from "./schedule-summary.ts";
import { scheduleRefreshIntervalMs } from "./schedule-badge.ts";
import {
	clearAllSchedules,
	createSessionSchedule,
	setScheduleFireListener,
	setSchedulerClockForTesting,
} from "./session-scheduler.ts";
import { clearWakeup } from "./wakeup-store.ts";

afterEach(() => {
	clearAllSchedules();
	clearWakeup();
	setActiveLoopSnapshot(null, null);
	setScheduleFireListener(null);
	setSchedulerClockForTesting(null);
});

describe("schedule-summary timing and plist inspection", () => {
	test("formatCountdown renders live second/minute/hour/day durations cleanly", () => {
		expect(formatCountdown(0)).toBe("due");
		expect(formatCountdown(4_200)).toBe("5s");
		expect(formatCountdown(125_000)).toBe("2m 05s");
		expect(formatCountdown(300_000)).toBe("5m");
		expect(formatCountdown(3_900_000)).toBe("1h 5m");
		expect(formatCountdown(90_000_000)).toBe("1d 1h");
	});

	test("extractPlistPrompt unescapes XML entities and nextPlistRunDate computes next fire", () => {
		const schedule = cronToLaunchdSchedule("*/15 * * * *")!;
		const xml = buildPlist(
			"com.nakata.cron.health",
			["/usr/local/bin/nakata", ...cronHeadlessArgs('Check API & "logs" <prod>')],
			schedule,
			{ NAKATA_CRON: "1", NAKATA_CRON_EXPR: "*/15 * * * *" },
		);

		expect(plistEnvString(xml, "NAKATA_CRON_EXPR")).toBe("*/15 * * * *");
		expect(extractPlistPrompt(xml)).toBe('Check API & "logs" <prod>');

		const base = new Date(2026, 11, 30, 14, 7, 20);
		const next = nextPlistRunDate(xml, base);
		expect(next).not.toBeNull();
		expect(next!.getHours()).toBe(14);
		expect(next!.getMinutes()).toBe(15);
		expect(formatCountdown(next!.getTime() - base.getTime())).toBe("7m 40s");
	});

	test("nextPlistRunDate supports StartInterval anchored to plist/log mtime", () => {
		const every7 = cronToLaunchdSchedule("*/7 * * * *")!;
		const xml = buildPlist(
			"com.nakata.cron.step7",
			["/bin/nakata", ...cronHeadlessArgs("poll queue")],
			every7,
			{ NAKATA_CRON: "1" },
		);
		const anchor = new Date(2026, 11, 30, 10, 0, 0).getTime();
		const now = new Date(anchor + 120_000); // 2m elapsed out of 7m
		const next = nextPlistRunDate(xml, now, anchor);
		expect(next).not.toBeNull();
		expect(next!.getTime() - now.getTime()).toBe(300_000); // 5m left
	});

	test("formatScheduleCadence turns cron into human label + raw expression", () => {
		expect(formatScheduleCadence({ cronExpression: "*/5 * * * *" })).toBe("every 5 min (*/5 * * * *)");
		expect(formatScheduleCadence({ cronExpression: "0 9 * * 1-5" })).toBe("weekdays 09:00 (0 9 * * 1-5)");
		expect(compactPromptText("line 1\n   line 2", 40)).toBe("line 1 line 2");
	});

	test("listAllScheduledItems merges session schedules and active /loop with live countdowns and cancels cleanly", () => {
		const now = new Date(2026, 11, 30, 12, 0, 0).getTime();
		setSchedulerClockForTesting({ now: () => now, random: () => 0 });
		setScheduleFireListener(() => {});

		createSessionSchedule({
			id: "api-watch",
			cronExpression: "*/5 * * * *",
			exactTiming: true,
			prompt: "Check production error rate and summarize spikes",
		});
		let loopStopped = false;
		setActiveLoopSnapshot(
			{
				prompt: "Run bun test and fix any regression",
				intervalMs: 120_000,
				nextFireAt: now + 90_000,
				startedAt: now - 30_000,
				iterations: 2,
				checkpoint: false,
				autonomous: false,
			},
			() => {
				loopStopped = true;
				setActiveLoopSnapshot(null, null);
				return true;
			},
		);

		const items = listAllScheduledItems(now);
		const loopItem = items.find((i) => i.source === "loop");
		const sessItem = items.find((i) => i.id === "api-watch");
		expect(loopItem).toBeDefined();
		expect(loopItem!.remainingText).toBe("1m 30s");
		expect(loopItem!.prompt).toContain("Run bun test");
		expect(sessItem).toBeDefined();
		expect(sessItem!.cadence).toBe("every 5 min");
		expect(sessItem!.remainingText).toBe("5m");
		expect(sessItem!.prompt).toContain("Check production error rate");

		expect(scheduleRefreshIntervalMs(now)).toBe(300);

		const listOut = renderUnifiedScheduleList(now);
		expect(listOut).toContain("api-watch");
		expect(listOut).toContain("every 5 min");
		expect(listOut).toContain("Check production error rate");
		expect(listOut).toContain("in 1m 30s");

		expect(cancelScheduledItem("loop:active").ok).toBe(true);
		expect(loopStopped).toBe(true);
		expect(cancelScheduledItem("session:api-watch").ok).toBe(true);
		expect(listAllScheduledItems(now).filter((i) => i.liveInSession)).toHaveLength(0);
	});
});
