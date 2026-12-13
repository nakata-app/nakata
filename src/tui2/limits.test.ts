import { describe, expect, test } from "bun:test";
import {
	INSIGHTS_RANGE_ORDER,
	INSIGHTS_TABS,
	MAX_QUEUED_CHARS,
	MAX_QUEUED_MESSAGES,
} from "./limits.ts";
import { WA_CODES } from "./whatsapp-codes.ts";

describe("whatsapp codes", () => {
	test("Turkey is the first entry", () => {
		expect(WA_CODES[0]).toEqual({ cc: "90", name: "Turkey" });
	});

	test("country codes are unique", () => {
		const codes = WA_CODES.map((c) => c.cc);
		expect(new Set(codes).size).toBe(codes.length);
	});
});

describe("limits", () => {
	test("insights tabs and ranges are ordered", () => {
		expect(INSIGHTS_TABS).toEqual(["settings", "status", "config", "usage", "stats"]);
		expect(INSIGHTS_RANGE_ORDER).toEqual(["all", "7d", "30d"]);
	});

	test("queue caps are sane", () => {
		expect(MAX_QUEUED_MESSAGES).toBeGreaterThan(0);
		expect(MAX_QUEUED_CHARS).toBeGreaterThan(MAX_QUEUED_MESSAGES);
	});
});
