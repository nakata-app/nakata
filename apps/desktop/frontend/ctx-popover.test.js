import { describe, expect, test } from "bun:test";
import { bar, ctxPopoverRows, formatTokens, localCtxBreakdown } from "./ctx-popover.js";

describe("ctxPopoverRows", () => {
	test("renders system/conversation/tools rows with percents", () => {
		const rows = ctxPopoverRows({
			total: 10_000,
			threshold: 110_000,
			pct: 9,
			source: "estimate",
			categories: { system: 2_000, conversation: 5_000, tools: 3_000, total: 10_000 },
		});
		expect(rows).toHaveLength(3);
		expect(rows[0].label).toBe("System & tools");
		expect(rows[0].pct).toBe(20);
		expect(rows[1].pct).toBe(50);
		expect(rows[2].pct).toBe(30);
		expect(rows[0].bar).toBe(bar(20, 12));
	});

	test("handles missing payload gracefully", () => {
		expect(ctxPopoverRows(null)).toEqual([]);
		expect(ctxPopoverRows(undefined)).toEqual([]);
		expect(ctxPopoverRows("nope")).toEqual([]);
	});

	test("zero totals yield zero percents without dividing by zero", () => {
		const rows = ctxPopoverRows({
			total: 0,
			threshold: 110_000,
			pct: 0,
			source: "estimate",
			categories: { system: 0, conversation: 0, tools: 0, total: 0 },
		});
		for (const row of rows) {
			expect(row.pct).toBe(0);
			expect(row.bar).toBe(bar(0, 12));
		}
	});
});

describe("bar", () => {
	test("draws filled and empty cells", () => {
		expect(bar(100, 4)).toBe("████");
		expect(bar(0, 4)).toBe("····");
		expect(bar(50, 4)).toBe("██··");
	});
	test("clamps out-of-range percentages", () => {
		expect(bar(150, 4)).toBe("████");
		expect(bar(-10, 4)).toBe("····");
	});
});

describe("formatTokens", () => {
	test("formats thousands compactly", () => {
		expect(formatTokens(12_345)).toBe("12.3k");
		expect(formatTokens(999)).toBe("999");
		expect(formatTokens(0)).toBe("0");
	});
	test("handles non-finite input", () => {
		expect(formatTokens(Number.NaN)).toBe("0");
		expect(formatTokens(undefined)).toBe("0");
	});
});

test("localCtxBreakdown splits the real context into system, conversation and tools", () => {
	const b = localCtxBreakdown(
		{ contextTokens: 21000, messages: [{ text: "x".repeat(250) }], ledger: [{ kind: "tool", input: { c: 1 }, result: "y".repeat(493) }] },
		110000,
	);
	expect(b.categories).toEqual({ system: 20700, conversation: 100, tools: 200, total: 21000 });
	expect(b.pct).toBe(19);
	expect(localCtxBreakdown({ contextTokens: 0 }, 110000)).toBe(null);
	// after compaction the stored turns exceed the real window: rows still sum to it
	const c = localCtxBreakdown({ contextTokens: 1000, messages: [{ text: "x".repeat(25000) }] }, 110000);
	expect(c.categories.conversation + c.categories.tools + c.categories.system).toBe(1000);
});
