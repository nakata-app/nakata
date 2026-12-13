// Smoke tests for src/utils/sliceAnsi.ts
// Covers: ANSI close injection, OSC 8 hyperlinks, CJK wide chars, combining
// marks (Devanagari), emoji ZWJ sequences, 256/RGB colors, control chars,
// BOM, empty/boundary slices, plain text, nested styles.
//
// All expected values verified by running the real implementation.

import sliceAnsi from "../src/utils/sliceAnsi.ts";

let passed = 0;
let failed = 0;

function check(label: string, got: unknown, expected: unknown): void {
	if (JSON.stringify(got) === JSON.stringify(expected)) {
		console.log(`  ok  ${label}`);
		passed++;
	} else {
		console.error(`  FAIL ${label}`);
		console.error(`       got:      ${JSON.stringify(got)}`);
		console.error(`       expected: ${JSON.stringify(expected)}`);
		failed++;
	}
}

// ---- 1. Plain text (no ANSI) ----
check("plain: slice [1,4]", sliceAnsi("abcdef", 1, 4), "bcd");
check("plain: slice [0,0] empty", sliceAnsi("abcdef", 0, 0), "");
check("plain: start beyond length", sliceAnsi("hi", 5, 10), "");

// ---- 2. ANSI close injection (style must not leak past slice boundary) ----
const bold = "\x1b[1mbolded text\x1b[0m";
check(
	"bold: slice [0,6] closes properly",
	sliceAnsi(bold, 0, 6),
	"\x1b[1mbolded\x1b[22m",
);

const red = "\x1b[31mabcde\x1b[0m";
check(
	"red: mid-slice [2,4] re-opens color",
	sliceAnsi(red, 2, 4),
	"\x1b[31mcd\x1b[39m",
);

// ---- 3. Nested / two-color spans ----
const twocolors = "\x1b[31mred\x1b[32mgreen\x1b[0m";
check(
	"nested colors: first part [0,3]",
	sliceAnsi(twocolors, 0, 3),
	"\x1b[31mred\x1b[39m",
);
check(
	"nested colors: second part [3,8]",
	sliceAnsi(twocolors, 3, 8),
	"\x1b[32mgreen\x1b[39m",
);

// ---- 4. 256-color and RGB true-color ----
const color256 = "\x1b[38;5;196mred256\x1b[0m";
check(
	"256-color: slice [0,6]",
	sliceAnsi(color256, 0, 6),
	"\x1b[38;5;196mred256\x1b[39m",
);

const rgb = "\x1b[38;2;255;0;0mRGBred\x1b[0m";
check(
	"RGB true-color: slice [0,6]",
	sliceAnsi(rgb, 0, 6),
	"\x1b[38;2;255;0;0mRGBred\x1b[39m",
);

// ---- 5. Underline ----
const underline = "\x1b[4munderlined\x1b[24m";
check(
	"underline: slice [0,5] closes underline",
	sliceAnsi(underline, 0, 5),
	"\x1b[4munder\x1b[24m",
);

// ---- 6. OSC 8 hyperlinks ----
const link = "\x1b]8;;https://example.com\x07click\x1b]8;;\x07";
check(
	"OSC 8: slice [0,3] closes hyperlink",
	sliceAnsi(link, 0, 3),
	"\x1b]8;;https://example.com\x07cli\x1b]8;;\x07",
);

// ---- 7. CJK wide characters (2 display cells each) ----
check("CJK: [0,4] == first two chars", sliceAnsi("你好世界", 0, 4), "你好");
check("CJK: [0,2] == first char only", sliceAnsi("你好世界", 0, 2), "你");
check("CJK: [2,4] == second char only", sliceAnsi("你好世界", 2, 4), "好");

// ---- 8. Emoji (2 cells) mixed with ASCII ----
const emoji = "🎉hello";
check("emoji: [0,2] is just the emoji", sliceAnsi(emoji, 0, 2), "🎉");
check("emoji: [2,7] is 'hello'", sliceAnsi(emoji, 2, 7), "hello");

// ---- 9. Mixed wide + narrow ----
const mixed = "a你b好c";
// display: a(1) 你(2) b(1) 好(2) c(1) => cells 0,1-2,3,4-5,6
check("mixed: [0,4] == a你b", sliceAnsi(mixed, 0, 4), "a你b");
check("mixed: [1,5] == 你b好", sliceAnsi(mixed, 1, 5), "你b好");

// ---- 10. Devanagari combining marks (zero-width, attach to base) ----
// 'भा' is base 'भ' + combining vowel 'ा' (width=0). Both belong to 1 display cell.
const deva = "भा";
check(
	"combining mark: slice [0,1] includes the combining vowel",
	sliceAnsi(deva, 0, 1),
	"भा",
);

// ---- 11. ZWJ family emoji (single grapheme cluster) ----
const family = "\u{1F468}‍\u{1F469}‍\u{1F467}";
check(
	"ZWJ family: slice [0,2] is the whole emoji",
	sliceAnsi(family, 0, 2),
	family,
);

// ---- 12. Control characters pass through ----
const withCtrl = "ab\x01cd";
check("control: slice [0,4] includes ctrl", sliceAnsi(withCtrl, 0, 4), "ab\x01cd");
check("control: slice [2,5] == cd (ctrl is 0-width)", sliceAnsi(withCtrl, 2, 5), "cd");

// ---- 13. start === end => empty ----
check("start===end: always empty", sliceAnsi("hello", 3, 3), "");

// ---- 14. Only ANSI codes, no text ----
const onlyAnsi = "\x1b[31m\x1b[0m";
check("only ANSI no text: slice [0,1]", sliceAnsi(onlyAnsi, 0, 1), "");

// ---- 15. Undefined end (slice to end of string) ----
check(
	"no end: sliceAnsi('hello world', 6) == 'world'",
	sliceAnsi("hello world", 6),
	"world",
);

// ---- 16. BOM at position 0 (width=0, should appear in output at start=0) ----
const bom = "﻿hello";
check("BOM: slice [0,3] includes BOM + hel", sliceAnsi(bom, 0, 3), "﻿hel");

// ---- 17. Empty input string ----
check("empty input: slice [0,5]", sliceAnsi("", 0, 5), "");

// ---- summary ----
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
