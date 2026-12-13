import { describe, expect, test } from "bun:test";
import { sessionAge, sessionStamp } from "./session-format.ts";

describe("sessionStamp", () => {
	test("renders MM-DD HH:MM in local time", () => {
		const ms = Date.UTC(2026, 0, 5, 3, 7);
		const d = new Date(ms);
		const pad = (n: number) => n.toString().padStart(2, "0");
		const expected = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
		expect(sessionStamp(ms)).toBe(expected);
		expect(sessionStamp(ms)).toMatch(/^\d{2}-\d{2} \d{2}:\d{2}$/);
	});
});

describe("sessionAge", () => {
	test("buckets by seconds/minutes/hours/days/months", () => {
		const now = Date.now();
		expect(sessionAge(now - 30_000)).toBe("30s");
		expect(sessionAge(now - 5 * 60_000)).toBe("5m");
		expect(sessionAge(now - 3 * 3_600_000)).toBe("3h");
		expect(sessionAge(now - 2 * 86_400_000)).toBe("2d");
		expect(sessionAge(now - 40 * 86_400_000)).toBe("1mo");
	});

	test("does not clamp future timestamps (returns negative seconds)", () => {
		expect(sessionAge(Date.now() + 10_000)).toMatch(/^-\d+s$/);
	});
});
