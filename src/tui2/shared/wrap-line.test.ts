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

test("wrapLine measures wide emojis accurately without dropping characters", () => {
	const input = "🚀✨🔥 Bu satırda emoji ve geniş karakterler var sonunu görebiliyor muyuz?";
	const lines = wrapLine(input, 30);
	expect(lines.every((l) => ansiVisibleWidth(l) <= 30)).toBe(true);
	expect(lines.join(" ")).toContain("geniş");
	expect(lines.join(" ")).toContain("görebiliyor");
	expect(lines.join(" ")).toContain("muyuz?");
});

test("wrapLine preserves bold, fg, and bg across wraps and clears on targeted resets", () => {
	const boldRed = wrapLine("\x1b[1;38;2;255;0;0mbold red text that wraps across lines\x1b[39m\x1b[22m", 18);
	expect(boldRed.length).toBeGreaterThanOrEqual(2);
	expect(boldRed[1]).toContain("\x1b[1m");
	expect(boldRed[1]).toContain("\x1b[38;2;255;0;0m");

	const codeBg = wrapLine("\x1b[48;2;30;30;30m\x1b[38;2;200;100;100mvery_long_inline_code_token_here\x1b[39m\x1b[49m plain after wrap", 16);
	expect(codeBg[1]).toContain("\x1b[48;2;30;30;30m");
	expect(codeBg[1]).toContain("\x1b[38;2;200;100;100m");
	expect(codeBg[codeBg.length - 1]).not.toMatch(/^\x1b\[(?:38|48);/);
});

test("wrapLine handles exact word boundary space, trailing spaces, and empty strings cleanly", () => {
	expect(wrapLine("", 10)).toEqual([]);
	expect(wrapLine("   ", 10)).toEqual(["   "]);
	expect(wrapLine("alpha beta gamma", 10)).toEqual(["alpha beta", "gamma"]);
	expect(wrapLine("alpha   beta gamma", 10)).toEqual(["alpha  ", "beta gamma"]);
});

