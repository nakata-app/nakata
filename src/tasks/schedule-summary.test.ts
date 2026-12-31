import { afterEach, describe, expect, test } from "bun:test";
import { buildPlist, cronHeadlessArgs, cronToLaunchdSchedule } from "../tools/cron-create.ts";
import {
	cancelScheduledItem,
	compactPromptText,
	extractPlistPrompt,
	formatCountdown,
	formatScheduleCadence,
	IMMINENT_OS_SCHEDULE_MS,
	invalidateScheduleSummaryCache,
	isForegroundSchedule,
	listAllScheduledItems,
	listForegroundScheduledItems,
	nextPlistRunDate,
	plistEnvString,
	renderUnifiedScheduleList,
	type ScheduledItemSnapshot,
	setActiveLoopSnapshot,
	warmupScheduleSummaryCache,
} from "./schedule-summary.ts";
import {
	buildScheduleBadge,
	computeScheduleRefreshIntervalMs,
	formatScheduleBadge,
	scheduleRefreshIntervalMs,
} from "./schedule-badge.ts";
import { listOneShotsFromFiles } from "./one-shot.ts";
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

	test("isForegroundSchedule keeps session jobs and imminent (<1h) OS jobs while deferring hours-away OS crons", () => {
		const sessionDistant: ScheduledItemSnapshot = {
			uid: "session:long-watch",
			id: "long-watch",
			source: "session",
			title: "long-watch",
			cadence: "4h timer",
			nextFireAt: Date.now() + 4 * 3_600_000,
			remainingMs: 4 * 3_600_000,
			remainingText: "4h",
			urgent: false,
			prompt: "Wait for nightly eval",
			status: "in-session timer",
			liveInSession: true,
		};
		const imminentOsCron: ScheduledItemSnapshot = {
			uid: "cron:health",
			id: "health",
			source: "cron",
			title: "health",
			cadence: "every 15 min",
			nextFireAt: Date.now() + 900_000,
			remainingMs: 900_000,
			remainingText: "15m",
			urgent: false,
			prompt: "Check API health",
			status: "loaded",
			liveInSession: false,
		};
		const distantOsCron: ScheduledItemSnapshot = {
			uid: "cron:daily-morning",
			id: "daily-morning",
			source: "cron",
			title: "daily-morning",
			cadence: "daily 08:00",
			nextFireAt: Date.now() + IMMINENT_OS_SCHEDULE_MS + 10_800_000,
			remainingMs: IMMINENT_OS_SCHEDULE_MS + 10_800_000,
			remainingText: "4h",
			urgent: false,
			prompt: "Morning summary",
			status: "loaded",
			liveInSession: false,
		};

		expect(isForegroundSchedule(sessionDistant)).toBe(true);
		expect(isForegroundSchedule(imminentOsCron)).toBe(true);
		expect(isForegroundSchedule(distantOsCron)).toBe(false);

		// Distant OS cron alone: quiet "1 cron" badge and NO background render timer.
		expect(formatScheduleBadge([distantOsCron])).toBe("1 cron");
		expect(computeScheduleRefreshIntervalMs([distantOsCron], false)).toBeNull();

		// Imminent OS cron (< 1h): full countdown+prompt in badge and 1s ticker.
		expect(formatScheduleBadge([imminentOsCron])).toBe("every 15 min · in 15m · health: Check API health");
		expect(computeScheduleRefreshIntervalMs([imminentOsCron], false)).toBe(1_000);

		// Session schedule + distant OS cron: session stays foreground, distant stays quiet suffix.
		expect(formatScheduleBadge([sessionDistant, distantOsCron])).toBe(
			"in 4h · long-watch: Wait for nightly… · 1 cron",
		);
		expect(computeScheduleRefreshIntervalMs([sessionDistant, distantOsCron], true)).toBe(300);
		expect(formatScheduleBadge([])).toBeUndefined();
		expect(computeScheduleRefreshIntervalMs([], false)).toBeNull();
	});

	test("SWR UI render path stays non-blocking, shares per-frame snapshot, and survives invalidation", async () => {
		invalidateScheduleSummaryCache();
		setScheduleFireListener(() => {});
		createSessionSchedule({ id: "frame-cache", durationSeconds: 180, prompt: "check frame" });

		// Repeated UI calls within one frame share the merged snapshot and stay coherent across mutations.
		const badge1 = buildScheduleBadge();
		const fg1 = listForegroundScheduledItems();
		const interval1 = scheduleRefreshIntervalMs();
		expect(badge1).toContain("check frame");
		expect(fg1).toHaveLength(1);
		expect(interval1).toBe(300);

		// Mutate session schedule -> next call must immediately reflect the change.
		expect(cancelScheduledItem("session:frame-cache").ok).toBe(true);
		expect(listForegroundScheduledItems()).toHaveLength(0);

		// Concurrent warmup + invalidation must not resurrect pre-invalidation state.
		const p = warmupScheduleSummaryCache();
		invalidateScheduleSummaryCache();
		await p;
		expect(listForegroundScheduledItems()).toHaveLength(0);
	});

	test("listOneShotsFromFiles parses valid plists from a shared listing and skips corrupt files", async () => {
		const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");
		const dir = mkdtempSync(join(tmpdir(), "oneshot-files-"));
		try {
			const label = "com.nakata.oneshot.1800000000-1";
			writeFileSync(
				join(dir, `${label}.plist`),
				`<plist><dict><key>ProgramArguments</key><array><string>/bin/sh</string><string>-c</string><string>'/bin/nakata' -p 'run check' >> '/tmp/x.log' 2>&1; rm -f '/tmp/x.plist'; launchctl remove '${label}'</string></array><key>StartCalendarInterval</key><dict><key>Month</key><integer>12</integer><key>Day</key><integer>31</integer><key>Hour</key><integer>23</integer><key>Minute</key><integer>59</integer></dict></dict></plist>`,
			);
			writeFileSync(join(dir, "com.nakata.oneshot.bad.plist"), "corrupt xml");
			writeFileSync(join(dir, "com.nakata.cron.other.plist"), "<plist/>");
			const jobs = listOneShotsFromFiles(
				[`${label}.plist`, "com.nakata.oneshot.bad.plist", "com.nakata.cron.other.plist", "missing.plist"],
				dir,
			);
			if (process.platform === "darwin") {
				expect(jobs).toHaveLength(1);
				expect(jobs[0]?.task).toBe("run check");
			} else {
				expect(jobs).toEqual([]);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
