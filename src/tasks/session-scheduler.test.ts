import { afterEach, describe, expect, test } from "bun:test";
import {
	cancelSessionSchedule,
	clearAllSchedules,
	createSessionSchedule,
	formatScheduleFireReminder,
	listSessionSchedules,
	nextCronDate,
	notifySessionActivity,
	parseCronExpression,
	type ScheduleFireEvent,
	setScheduleChangeListener,
	setScheduleFireListener,
	setSchedulerClockForTesting,
} from "./session-scheduler.ts";

class FakeClock {
	nowMs: number;
	private nextId = 1;
	private timers = new Map<number, { fireAt: number; fn: () => void }>();

	constructor(startIso: string) {
		this.nowMs = new Date(startIso).getTime();
	}

	install(randomVal = 0): void {
		setSchedulerClockForTesting({
			now: () => this.nowMs,
			setTimeout: (fn, ms) => {
				const id = this.nextId++;
				this.timers.set(id, { fireAt: this.nowMs + ms, fn });
				return id as unknown as ReturnType<typeof setTimeout>;
			},
			clearTimeout: (handle) => {
				this.timers.delete(handle as unknown as number);
			},
			random: () => randomVal,
		});
	}

	advanceBy(ms: number): void {
		const target = this.nowMs + ms;
		while (true) {
			let earliestId: number | null = null;
			let earliestAt = Infinity;
			for (const [id, t] of this.timers) {
				if (t.fireAt <= target && t.fireAt < earliestAt) {
					earliestAt = t.fireAt;
					earliestId = id;
				}
			}
			if (earliestId === null) break;
			const entry = this.timers.get(earliestId)!;
			this.timers.delete(earliestId);
			this.nowMs = entry.fireAt;
			entry.fn();
		}
		this.nowMs = target;
	}

	pendingCount(): number {
		return this.timers.size;
	}
}

afterEach(() => {
	clearAllSchedules();
	setScheduleFireListener(null);
	setScheduleChangeListener(null);
	setSchedulerClockForTesting(null);
});

describe("parseCronExpression & nextCronDate", () => {
	test("parses stepped minutes, ranges, lists, and Sunday=7", () => {
		const p1 = parseCronExpression("*/5 * * * *");
		expect(p1).not.toBeNull();
		expect(p1!.minutes.size).toBe(12);
		expect(p1!.minutes.has(0)).toBe(true);
		expect(p1!.minutes.has(55)).toBe(true);

		const p2 = parseCronExpression("30 9,18 * * 1-5,7");
		expect(p2).not.toBeNull();
		expect([...p2!.hours]).toEqual([9, 18]);
		expect(p2!.dows.has(0)).toBe(true);
		expect(p2!.dows.has(5)).toBe(true);
		expect(p2!.dows.has(6)).toBe(false);

		expect(parseCronExpression("*/0 * * * *")).toBeNull();
		expect(parseCronExpression("60 * * * *")).toBeNull();
		expect(parseCronExpression("* * * *")).toBeNull();
	});

	test("computes exact next fire date for */5 and leap day", () => {
		const p5 = parseCronExpression("*/5 * * * *")!;
		const base = new Date(2026, 5, 10, 14, 12, 30, 0);
		const next = nextCronDate(p5, base)!;
		expect(next.getHours()).toBe(14);
		expect(next.getMinutes()).toBe(15);
		expect(next.getSeconds()).toBe(0);

		const leap = parseCronExpression("0 0 29 2 *")!;
		const nextLeap = nextCronDate(leap, new Date(2026, 0, 1, 0, 0, 0))!;
		expect(nextLeap.getFullYear()).toBe(2028);
		expect(nextLeap.getMonth()).toBe(1);
		expect(nextLeap.getDate()).toBe(29);
	});
});

describe("session-scheduler lifecycle", () => {
	test("one-shot timer fires once, removes itself, and clears handle", () => {
		const fc = new FakeClock("2026-06-10T10:00:00.000Z");
		fc.install();
		const fired: ScheduleFireEvent[] = [];
		let changes = 0;
		setScheduleFireListener((e) => fired.push(e));
		setScheduleChangeListener(() => {
			changes += 1;
		});

		const res = createSessionSchedule({
			id: "gpu-check",
			durationSeconds: 120,
			prompt: "Check L4 training log",
		});
		expect(res.ok).toBe(true);
		expect(listSessionSchedules().length).toBe(1);
		expect(fc.pendingCount()).toBe(1);

		fc.advanceBy(119_000);
		expect(fired.length).toBe(0);

		fc.advanceBy(1_000);
		expect(fired.length).toBe(1);
		expect(fired[0]!.id).toBe("gpu-check");
		expect(fired[0]!.completed).toBe(true);
		expect(fired[0]!.fireCount).toBe(1);
		expect(listSessionSchedules().length).toBe(0);
		expect(fc.pendingCount()).toBe(0);
		expect(changes).toBeGreaterThanOrEqual(2);

		const reminder = formatScheduleFireReminder(fired[0]!);
		expect(reminder).toContain("<system-reminder>");
		expect(reminder).toContain("Check L4 training log");
		expect(reminder).toContain("completed");
	});

	test("recurring cron fires repeatedly up to maxIterations and respects exactTiming vs jitter", () => {
		const fc = new FakeClock("2026-06-10T10:00:00.000Z");
		fc.install(0.5); // non-zero random for jitter check
		const fired: ScheduleFireEvent[] = [];
		setScheduleFireListener((e) => fired.push(e));

		const jittered = createSessionSchedule({
			id: "poll-jitter",
			cronExpression: "*/5 * * * *",
			prompt: "Poll status",
			maxIterations: 2,
			exactTiming: false,
		});
		expect(jittered.ok).toBe(true);
		// 5m = 300_000ms -> 10% capped at 15_000ms; 0.5 * 15_000 = 7_500ms jitter
		expect(jittered.ok && jittered.schedule.nextFireAt % 60_000).toBe(7_500);

		const exact = createSessionSchedule({
			id: "poll-exact",
			cronExpression: "*/5 * * * *",
			prompt: "Exact poll",
			maxIterations: 2,
			exactTiming: true,
		});
		expect(exact.ok).toBe(true);
		expect(exact.ok && exact.schedule.nextFireAt % 60_000).toBe(0);

		fc.advanceBy(11 * 60_000);
		expect(fired.filter((e) => e.id === "poll-exact").length).toBe(2);
		expect(fired.filter((e) => e.id === "poll-jitter").length).toBe(2);
		expect(fired.find((e) => e.id === "poll-exact" && e.fireCount === 1)!.completed).toBe(false);
		expect(fired.find((e) => e.id === "poll-exact" && e.fireCount === 2)!.completed).toBe(true);
		expect(listSessionSchedules().length).toBe(0);
		expect(fc.pendingCount()).toBe(0);
	});

	test("cancelOnActivity cancels matching one-shot timers early without touching recurring crons", () => {
		const fc = new FakeClock("2026-06-10T10:00:00.000Z");
		fc.install();
		const fired: ScheduleFireEvent[] = [];
		setScheduleFireListener((e) => fired.push(e));

		createSessionSchedule({ id: "t-cancel", durationSeconds: 60, prompt: "A", cancelOnActivity: true });
		createSessionSchedule({ id: "t-keep", durationSeconds: 60, prompt: "B", cancelOnActivity: false });
		createSessionSchedule({ id: "c-keep", cronExpression: "*/5 * * * *", prompt: "C" });

		const cancelled = notifySessionActivity("user");
		expect(cancelled.map((s) => s.id)).toEqual(["t-cancel"]);
		expect(listSessionSchedules().map((s) => s.id).sort()).toEqual(["c-keep", "t-keep"]);

		fc.advanceBy(60_000);
		expect(fired.map((e) => e.id)).toEqual(["t-keep"]);
	});

	test("cancelSessionSchedule and clearAllSchedules prevent leaked timers", () => {
		const fc = new FakeClock("2026-06-10T10:00:00.000Z");
		fc.install();
		const fired: ScheduleFireEvent[] = [];
		setScheduleFireListener((e) => fired.push(e));

		createSessionSchedule({ id: "a", durationSeconds: 30, prompt: "A" });
		createSessionSchedule({ id: "b", cronExpression: "*/5 * * * *", prompt: "B" });
		expect(cancelSessionSchedule("a")?.id).toBe("a");
		expect(cancelSessionSchedule("missing")).toBeNull();
		expect(clearAllSchedules()).toBe(1);
		expect(fc.pendingCount()).toBe(0);

		fc.advanceBy(10 * 60_000);
		expect(fired.length).toBe(0);
	});

	test("rejects conflicting or invalid inputs", () => {
		expect(createSessionSchedule({ durationSeconds: 10, cronExpression: "*/5 * * * *", prompt: "x" }).ok).toBe(false);
		expect(createSessionSchedule({ prompt: "x" }).ok).toBe(false);
		expect(createSessionSchedule({ durationSeconds: 0, prompt: "x" }).ok).toBe(false);
		expect(createSessionSchedule({ durationSeconds: 999999, prompt: "x" }).ok).toBe(false);
		expect(createSessionSchedule({ id: "all", durationSeconds: 10, prompt: "x" }).ok).toBe(false);
	});
});
