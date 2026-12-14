import { expect, test } from "bun:test";
import { ansiVisibleWidth } from "../markdown.ts";
import { wrapLine } from "./wrap-line.ts";

test("wrapLine keeps ordinary prose on word boundaries", () => {
	const lines = wrapLine("alpha beta gamma delta", 12);
	expect(lines).toEqual(["alpha beta", "gamma delta"]);
	expect(lines.every((line) => ansiVisibleWidth(line) <= 12)).toBe(true);
});

test("wrapLine hard-wraps an unbroken long token", () => {
	const lines = wrapLine("abcdefghijklmnopqrst", 7);
	expect(lines).toEqual(["abcdefg", "hijklmn", "opqrst"]);
	expect(lines.every((line) => ansiVisibleWidth(line) <= 7)).toBe(true);
});

test("wrapLine preserves ANSI colour across wrapped prose", () => {
	const lines = wrapLine("\x1b[35malpha beta gamma delta", 12);
	expect(lines).toHaveLength(2);
	expect(lines[0]).toContain("alpha beta");
	expect(lines[1]).toContain("\x1b[35m");
	expect(lines[1]).toContain("gamma delta");
});

test("wrapLine preserves OSC 8 hyperlinks across wrap boundaries", () => {
	const link = "\x1b]8;;https://example.com\x1b\\superlonghyperlinktext\x1b]8;;\x1b\\";
	const lines = wrapLine(link, 10);
	expect(lines.length).toBeGreaterThan(1);
	// Every line must have visible width <= 10
	expect(lines.every((l) => ansiVisibleWidth(l) <= 10)).toBe(true);
	// Both parts must contain the OSC 8 target
	expect(lines[0]).toContain("https://example.com");
	expect(lines[1]).toContain("https://example.com");
});

