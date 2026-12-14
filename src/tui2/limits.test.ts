import { describe, expect, test } from "bun:test";
import {
	INSIGHTS_RANGE_ORDER,
	INSIGHTS_TABS,
	MAX_QUEUED_CHARS,
	MAX_QUEUED_MESSAGES,
} from "./limits.ts";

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
