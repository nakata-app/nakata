import { expect, test } from "bun:test";
import { copySelection, highlightSelection, selectionSpan } from "./mouse-selection.ts";

test("wide glyphs, joined emoji and combining accents are never split", () => {
	for (const glyph of ["界", "👨‍👩‍👧‍👦", "🇹🇷", "e\u0301", "ş"]) {
		const width = Bun.stringWidth(glyph);
		const span = { from: 1, to: 1, fromCol: width + 1, toCol: width + 1 };
		expect(copySelection([`a${glyph}z`], span)).toBe(glyph);
		expect(highlightSelection(`a${glyph}z`, 1, span)).toBe(`a\x1b[7m${glyph}\x1b[27mz`);
	}
});

test("partial multiline selection is the same when dragged backwards", () => {
	const span = selectionSpan({ row: 3, col: 2 }, { row: 1, col: 3 });
	const lines = ["abcd", "", "efgh"];
	expect(copySelection(lines, span)).toBe("cd\n\nef");
	expect(highlightSelection(lines[0]!, 1, span)).toBe("ab\x1b[7mcd\x1b[27m");
	expect(highlightSelection(lines[2]!, 3, span)).toBe("\x1b[7mef\x1b[27mgh");
});

test("selection survives inner ANSI resets and stops before unselected text", () => {
	const span = { from: 2, to: 2, fromCol: 3, toCol: 4 };
	const line = "a\x1b[31mbc\x1b[0md\x1b[32mef\x1b[0m";
	expect(highlightSelection(line, 2, span)).toBe("a\x1b[31mb\x1b[7mc\x1b[0m\x1b[7md\x1b[32m\x1b[7m\x1b[27mef\x1b[0m");
	expect(highlightSelection(line, 1, span)).toBe(line);
	expect(copySelection(["a"], { from: 1, to: 1, fromCol: 5, toCol: 9 })).toBe("");
});

test("palette index seven is a colour, not reverse video", () => {
	const span = { from: 1, to: 1, fromCol: 2, toCol: 2 };
	expect(highlightSelection("\x1b[38;5;7mabc", 1, span)).toBe("\x1b[38;5;7ma\x1b[7mb\x1b[27mc");
});
