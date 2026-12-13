import { describe, expect, test } from "bun:test";
import { AnsiScreen, replayCast } from "./ansi-screen.ts";

const ESC = "\x1b";
const BEL = "\x07";

describe("AnsiScreen", () => {
	test("writes plain text and wraps at width", () => {
		const s = new AnsiScreen(5, 3);
		s.write("abcdef");
		const snap = s.snapshot();
		expect(snap.rows[0]).toBe("abcde");
		expect(snap.rows[1]).toBe("f");
		expect(snap.cursor).toEqual({ row: 1, col: 1, visible: true });
	});

	test("CR returns to column 0 without advancing row", () => {
		const s = new AnsiScreen(10, 3);
		s.write("hello\rX");
		expect(s.snapshot().rows[0]).toBe("Xello");
	});

	test("LF advances row and scrolls at the bottom", () => {
		const s = new AnsiScreen(5, 2);
		s.write("aaaa\nbbbb\ncccc");
		const snap = s.snapshot();
		expect(snap.rows[0]).toBe("bbbb");
		expect(snap.rows[1]).toBe("cccc");
	});

	test("CUP positions the cursor (1-indexed)", () => {
		const s = new AnsiScreen(10, 5);
		s.write(`${ESC}[3;4HX`);
		expect(s.snapshot().rows[2]).toBe("   X");
	});

	test("EL 2K clears the whole line", () => {
		const s = new AnsiScreen(20, 3);
		s.write("hello world");
		s.write(`${ESC}[2K`);
		expect(s.snapshot().rows[0]).toBe("");
	});

	test("EL 0K clears from cursor to end of line", () => {
		const s = new AnsiScreen(20, 3);
		s.write("hello world");
		s.write(`${ESC}[6G${ESC}[K`);
		expect(s.snapshot().rows[0]).toBe("hello");
	});

	test("ED 2J clears the whole screen", () => {
		const s = new AnsiScreen(10, 3);
		s.write("aaaa\nbbbb\ncccc");
		s.write(`${ESC}[2J`);
		expect(s.snapshot().rows).toEqual(["", "", ""]);
	});

	test("SGR colors are stripped (plain-text snapshot)", () => {
		const s = new AnsiScreen(20, 2);
		s.write(`${ESC}[38;5;212m${ESC}[1mNakata${ESC}[0m`);
		expect(s.snapshot().rows[0]).toBe("Nakata");
	});

	test("OSC-8 hyperlink and OSC title are stripped", () => {
		const s = new AnsiScreen(30, 2);
		s.write(`${ESC}]8;;https://x.dev${BEL}link${ESC}]8;;${BEL}`);
		s.write(`${ESC}]0;title${BEL}`);
		expect(s.snapshot().rows[0]).toBe("link");
	});

	test("DEC 1049 alt-screen enter clears and homes the cursor", () => {
		const s = new AnsiScreen(10, 3);
		s.write("leftover");
		s.write(`${ESC}[?1049h`);
		expect(s.snapshot().rows[0]).toBe("");
		expect(s.snapshot().cursor).toEqual({ row: 0, col: 0, visible: true });
	});

	test("DEC 25 cursor visibility is tracked", () => {
		const s = new AnsiScreen(10, 3);
		s.write(`${ESC}[?25l`);
		expect(s.snapshot().cursor.visible).toBe(false);
		s.write(`${ESC}[?25h`);
		expect(s.snapshot().cursor.visible).toBe(true);
	});

	test("frame-writer diff repaint pattern renders correctly", () => {
		// The TUI2 frame-writer emits: cursorPosition(row,col) + ERASE_LINE + content
		// for each changed row, wrapped in BSU/ESU. Simulate a 2-row repaint.
		const s = new AnsiScreen(20, 3);
		s.write(`${ESC}[?1049h`); // enter alt screen
		s.write(`${ESC}[1;1H${ESC}[2Kheader`);
		s.write(`${ESC}[2;1H${ESC}[2Kbody line`);
		s.write(`${ESC}[3;1H${ESC}[2K`);
		const snap = s.snapshot();
		expect(snap.rows[0]).toBe("header");
		expect(snap.rows[1]).toBe("body line");
		expect(snap.rows[2]).toBe("");
	});

	test("BSU/ESU synchronized-update markers are ignored", () => {
		const s = new AnsiScreen(20, 2);
		s.write(`${ESC}[?2026h${ESC}[1;1H${ESC}[2Khi${ESC}[?2026l`);
		expect(s.snapshot().rows[0]).toBe("hi");
	});
});

describe("replayCast", () => {
	test("replays base64 chunks and returns the final snapshot", () => {
		const b64 = (s: string) =>
			Buffer.from(s, "utf8").toString("base64");
		const cast: Array<[number, string]> = [
			[0.0, b64(`${ESC}[?1049h`)],
			[0.1, b64(`${ESC}[1;1H${ESC}[2Khello`)],
			[0.2, b64(`${ESC}[2;1H${ESC}[2Kworld`)],
		];
		const snap = replayCast(cast, 20, 5);
		expect(snap.rows[0]).toBe("hello");
		expect(snap.rows[1]).toBe("world");
	});
});
