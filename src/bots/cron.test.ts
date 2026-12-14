import { expect, test } from "bun:test";
import { cronError, cronMatches, describeCron, nextOccurrence, occurrencesBetween, parseCron } from "./cron.ts";

const at = (s: string) => new Date(s); // local time, like the scheduler

test("fields support lists, ranges, steps and 7 as Sunday", () => {
	const c = parseCron("*/15 9-17 * * 1-5");
	expect([...c.minute]).toEqual([0, 15, 30, 45]);
	expect(c.hour.has(9) && c.hour.has(17) && !c.hour.has(18)).toBe(true);
	expect(parseCron("0 0 * * 7").dow.has(0)).toBe(true);
	expect(parseCron("5,10 1 * * *").minute).toEqual(new Set([5, 10]));
	expect(cronError("60 * * * *")).toContain("minute");
	expect(cronError("* * *")).toContain("5 fields");
	expect(cronError("1-x * * * *")).toContain("minute");
});

test("day-of-month and day-of-week match either when both are set", () => {
	const c = parseCron("0 9 1 * 1"); // the 1st, or any Monday
	expect(cronMatches(c, at("2026-11-02T09:00:00"))).toBe(true); // a Monday
	expect(cronMatches(c, at("2026-12-01T09:00:00"))).toBe(true); // the 1st (Tuesday)
	expect(cronMatches(c, at("2026-11-03T09:00:00"))).toBe(false);
});

test("occurrences are listed oldest first, after the start and up to the end", () => {
	const c = parseCron("0 * * * *");
	const got = occurrencesBetween(c, at("2026-10-30T01:00:00"), at("2026-10-30T04:30:00"));
	expect(got.map((d) => d.getHours())).toEqual([2, 3, 4]);
	expect(nextOccurrence(parseCron("30 8 * * *"), at("2026-10-30T09:00:00"))?.getDate()).toBe(31);
	expect(nextOccurrence(parseCron("0 0 31 2 *"), at("2026-01-01T00:00:00"))).toBeNull();
});

test("common shapes read as words", () => {
	expect(describeCron("0 9 * * *")).toBe("daily 09:00");
	expect(describeCron("30 8 * * 1-5")).toBe("weekdays 08:30");
	expect(describeCron("0 18 * * 5")).toBe("Fri 18:00");
	expect(describeCron("*/10 * * * *")).toBe("every 10 min");
	expect(describeCron("15 * * * *")).toBe("hourly at :15");
	expect(describeCron("0 9 1 * *")).toBe("monthly on day 1 09:00");
	expect(describeCron("0 9-17 * * *")).toBe("0 9-17 * * *");
});
