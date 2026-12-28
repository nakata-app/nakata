import { describe, expect, test } from "bun:test";
import { cronPromptPreview, formatCronJob, formatSchedule, lastRunSummary, scheduleAction, scheduleState } from "./schedule-view.js";

const NOW = Date.parse("2026-10-29T15:40:00");

describe("scheduled task display", () => {
	test("a one-off that already ran is history, not upcoming", () => {
		// "at" carries no zone (the CLI's local time); the run fired a minute later.
		const at = "2026-10-16T20:00:00";
		const task = { at, last: { at: new Date(Date.parse(at) + 104_000).toISOString(), ok: true, text: "x" } };
		expect(scheduleState(task, NOW)).toBe("done");
		expect(formatSchedule(task, NOW)).toBe("Ran 16 Oct ✓");
		expect(scheduleAction(task, NOW)).toBe("Remove");
		expect(formatSchedule({ ...task, last: { ...task.last, ok: false } }, NOW)).toBe("Ran 16 Oct · failed");
	});

	test("a one-off whose time passed without a run is missed; a future one is upcoming", () => {
		expect(formatSchedule({ at: "2026-10-20T09:00:00" }, NOW)).toBe("Missed (20 Oct 09:00)");
		expect(scheduleAction({ at: "2026-10-20T09:00:00" }, NOW)).toBe("Remove");
		expect(formatSchedule({ at: "2026-11-02T09:30:00" }, NOW)).toBe("Once 2 Nov 09:30");
		expect(scheduleAction({ at: "2026-11-02T09:30:00" }, NOW)).toBe("Cancel");
	});

	test("cron schedules read naturally and never garble an hourly one", () => {
		expect(formatSchedule({ schedule: "0 9 * * *" })).toBe("Daily 09:00");
		expect(formatSchedule({ schedule: "30 8 * * 1-5" })).toBe("Weekdays 08:30");
		expect(formatSchedule({ schedule: "0 18 * * 5" })).toBe("Fri 18:00");
		expect(formatSchedule({ schedule: "15 * * * *" })).toBe("Hourly at :15");
		expect(formatSchedule({ schedule: "*/10 * * * *" })).toBe("Cron */10 * * * *");
		expect(scheduleState({ schedule: "0 9 * * *" })).toBe("recurring");
	});

	test("the summary is the run's conclusion, not its first narration line", () => {
		const text = "Sayfa 429 (rate limit) verdi. Tekrar deneyeceğim.\n\nArama indeksine bakıyorum.\n\n## IPI Black 2026 — kayıt durumu 🔴\n\n**Özet:** IPI Black, **300.000$** ödüllü bir yarışma.";
		expect(lastRunSummary(text)).toBe("IPI Black 2026 — kayıt durumu 🔴 Özet: IPI Black, 300.000$ ödüllü bir yarışma.");
		expect(lastRunSummary("first part\n\nfinal answer here")).toBe("final answer here");
		expect(lastRunSummary("x".repeat(400)).length).toBe(160);
	});

	test("persistent cron jobs read from launchd/crontab shapes", () => {
		expect(formatCronJob({ schedule: { kind: "interval", seconds: 3600 } })).toBe("Every 1h");
		expect(formatCronJob({ schedule: { kind: "interval", seconds: 300 } })).toBe("Every 5m");
		expect(formatCronJob({ schedule: { kind: "interval", seconds: 45 } })).toBe("Every 45s");
		expect(formatCronJob({ schedule: { kind: "calendar", entries: [{ minute: 0, hour: 9 }] } })).toBe("Daily 09:00");
		expect(formatCronJob({ schedule: { kind: "calendar", entries: [{ minute: 30, hour: 8, weekday: 1 }] } })).toBe("Mon 08:30");
		expect(
			formatCronJob({
				schedule: { kind: "calendar", entries: [{ minute: 0 }, { minute: 5 }, { minute: 10 }, { minute: 15 }] },
			}),
		).toBe("Every 5m");
		expect(
			formatCronJob({
				schedule: {
					kind: "calendar",
					entries: [{ minute: 0, hour: 9 }, { minute: 0, hour: 12 }, { minute: 0, hour: 19 }],
				},
			}),
		).toBe("Daily 09:00, Daily 12:00, Daily 19:00");
		expect(
			formatCronJob({
				schedule: {
					kind: "calendar",
					entries: Array.from({ length: 5 }, (_, i) => ({ minute: 0, hour: i })),
				},
			}),
		).toBe("Daily 00:00 (+4 more slots)");
		expect(formatCronJob({ schedule: { kind: "raw", expr: "0 9 * * *" } })).toBe("Cron 0 9 * * *");
		expect(formatCronJob({ schedule: { kind: "raw", expr: "" } })).toBe("Cron");
	});

	test("cron prompt preview collapses whitespace and cuts long prompts", () => {
		expect(cronPromptPreview({ prompt: "  Summarize\n\n  the   news  " })).toBe("Summarize the news");
		expect(cronPromptPreview({ prompt: "x".repeat(300) }).length).toBe(140);
		expect(cronPromptPreview({ prompt: "x".repeat(300) }).endsWith("…")).toBe(true);
		expect(cronPromptPreview({})).toBe("");
	});
});
