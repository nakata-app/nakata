import { expect, test } from "bun:test";
import { currentDateSection } from "./current-date.ts";

test("the current-date section states the local date, weekday, time and offset", () => {
	const at = new Date("2026-10-29T11:31:00Z");
	const s = currentDateSection(at, "Europe/Istanbul");
	expect(s).toContain("Today is Thursday, October 29, 2026 (2026-10-29)");
	expect(s).toContain("local time 14:31 (Europe/Istanbul, UTC+03:00)");
	// the local date, not UTC's, decides "today" near midnight
	expect(currentDateSection(new Date("2026-10-29T22:30:00Z"), "Europe/Istanbul")).toContain("(2026-10-30)");
	expect(currentDateSection(at, "America/Los_Angeles")).toContain("UTC-07:00");
});
