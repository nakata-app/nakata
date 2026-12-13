#!/usr/bin/env bun
// Smoke test for src/ink/termio/csi.ts: the pure CSI (Control Sequence Introducer)
// byte classifiers, sequence builder, and the cursor/erase/scroll generators the TUI
// emits. 0 coverage before this. Pure (no I/O). The byte-range classifiers are the
// VT100 spec boundaries that the same class of escape-parsing bug (see the earlyInput
// fix) hinges on, so they are pinned exhaustively at their edges. ASCII-only on
// purpose: this file carries control bytes inside string LITERALS (ESC = \x1b), and
// keeping the source itself plain ASCII avoids any binary-classification noise.

import {
	CSI,
	CSI_PREFIX,
	CURSOR_HOME,
	CURSOR_LEFT,
	CURSOR_RESTORE,
	CURSOR_SAVE,
	CURSOR_STYLES,
	csi,
	cursorBack,
	cursorDown,
	cursorForward,
	cursorMove,
	cursorPosition,
	cursorTo,
	cursorUp,
	DISABLE_KITTY_KEYBOARD,
	DISABLE_MODIFY_OTHER_KEYS,
	ENABLE_KITTY_KEYBOARD,
	ENABLE_MODIFY_OTHER_KEYS,
	ERASE_LINE,
	ERASE_SCROLLBACK,
	eraseLine,
	eraseLines,
	eraseScreen,
	eraseToEndOfLine,
	eraseToEndOfScreen,
	eraseToStartOfLine,
	eraseToStartOfScreen,
	FOCUS_IN,
	FOCUS_OUT,
	isCSIFinal,
	isCSIIntermediate,
	isCSIParam,
	PASTE_END,
	PASTE_START,
	RESET_SCROLL_REGION,
	scrollDown,
	scrollUp,
	setScrollRegion,
} from "../src/termio/csi.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

const ESC = "\x1b";

function main(): void {
	// CSI_PREFIX is ESC + '['
	check("CSI_PREFIX is ESC[", CSI_PREFIX === `${ESC}[`);

	// byte classifiers: parameter bytes are 0x30..0x3f
	check("isCSIParam true at low edge 0x30", isCSIParam(0x30) === true);
	check("isCSIParam true at high edge 0x3f", isCSIParam(0x3f) === true);
	check("isCSIParam false just below (0x2f)", isCSIParam(0x2f) === false);
	check("isCSIParam false just above (0x40)", isCSIParam(0x40) === false);

	// intermediate bytes are 0x20..0x2f
	check("isCSIIntermediate true at 0x20", isCSIIntermediate(0x20) === true);
	check("isCSIIntermediate true at 0x2f", isCSIIntermediate(0x2f) === true);
	check("isCSIIntermediate false just below (0x1f)", isCSIIntermediate(0x1f) === false);
	check("isCSIIntermediate false just above (0x30)", isCSIIntermediate(0x30) === false);

	// final bytes are 0x40..0x7e (@ through ~)
	check("isCSIFinal true at low edge 0x40 (@)", isCSIFinal(0x40) === true);
	check("isCSIFinal true at high edge 0x7e (~)", isCSIFinal(0x7e) === true);
	check("isCSIFinal false just below (0x3f)", isCSIFinal(0x3f) === false);
	check("isCSIFinal false just above (0x7f DEL)", isCSIFinal(0x7f) === false);
	// the param/final boundary is exactly where the earlyInput bug lived ('[' = 0x5b is final)
	check("'[' (0x5b) classifies as a FINAL byte, not a param", isCSIFinal(0x5b) === true && isCSIParam(0x5b) === false);

	// csi() builder
	check("csi() with no args is the bare prefix", csi() === CSI_PREFIX);
	check("csi(single) appends the raw body", csi("H") === `${ESC}[H`);
	check("csi(param, final) joins param then final", csi(2, "K") === `${ESC}[2K`);
	check("csi(p1, p2, final) joins params with ';'", csi(1, 2, "H") === `${ESC}[1;2H`);

	// cursor generators (n === 0 is a no-op)
	check("cursorUp() defaults to 1 (CSI 1 A)", cursorUp() === `${ESC}[1A`);
	check("cursorUp(0) is empty (no-op)", cursorUp(0) === "");
	check("cursorDown(3) is CSI 3 B", cursorDown(3) === `${ESC}[3B`);
	check("cursorForward(2) is CSI 2 C", cursorForward(2) === `${ESC}[2C`);
	check("cursorBack(4) is CSI 4 D", cursorBack(4) === `${ESC}[4D`);
	check("cursorPosition(2,5) is CSI 2;5 H", cursorPosition(2, 5) === `${ESC}[2;5H`);
	check("CURSOR_HOME is CSI H", CURSOR_HOME === `${ESC}[H`);
	check("CURSOR_LEFT is CSI G", CURSOR_LEFT === `${ESC}[G`);

	// cursorMove: horizontal first, then vertical; 0,0 is empty
	check("cursorMove(0,0) is empty", cursorMove(0, 0) === "");
	check("cursorMove(-2,3) is back-then-down", cursorMove(-2, 3) === `${ESC}[2D${ESC}[3B`);
	check("cursorMove(2,-1) is forward-then-up", cursorMove(2, -1) === `${ESC}[2C${ESC}[1A`);

	// erase generators
	check("eraseToEndOfLine is CSI K", eraseToEndOfLine() === `${ESC}[K`);
	check("eraseToStartOfLine is CSI 1 K", eraseToStartOfLine() === `${ESC}[1K`);
	check("eraseLine is CSI 2 K", eraseLine() === `${ESC}[2K`);
	check("eraseScreen is CSI 2 J", eraseScreen() === `${ESC}[2J`);
	check("eraseToEndOfScreen is CSI J", eraseToEndOfScreen() === `${ESC}[J`);
	check("eraseToStartOfScreen is CSI 1 J", eraseToStartOfScreen() === `${ESC}[1J`);
	check("ERASE_SCROLLBACK is CSI 3 J", ERASE_SCROLLBACK === `${ESC}[3J`);
	check("eraseLines(0) is empty", eraseLines(0) === "");
	check("eraseLines(1) is one erase + cursor-to-col-1", eraseLines(1) === ERASE_LINE + CURSOR_LEFT);
	check("eraseLines(2) erases, moves up, erases, homes column", eraseLines(2) === `${ERASE_LINE}${ESC}[1A${ERASE_LINE}${CURSOR_LEFT}`);

	// scroll
	check("scrollUp() defaults to CSI 1 S", scrollUp() === `${ESC}[1S`);
	check("scrollUp(0) is empty", scrollUp(0) === "");
	check("scrollDown() defaults to CSI 1 T", scrollDown() === `${ESC}[1T`);
	check("scrollDown(3) is CSI 3 T", scrollDown(3) === `${ESC}[3T`);
	check("scrollDown(0) is empty", scrollDown(0) === "");
	check("setScrollRegion(2,10) is CSI 2;10 r", setScrollRegion(2, 10) === `${ESC}[2;10r`);

	// input markers sent BY the terminal (bracketed paste, focus events)
	check("PASTE_START is CSI 200 ~", PASTE_START === `${ESC}[200~`);
	check("PASTE_END is CSI 201 ~", PASTE_END === `${ESC}[201~`);
	check("FOCUS_IN is CSI I", FOCUS_IN === `${ESC}[I`);
	check("FOCUS_OUT is CSI O", FOCUS_OUT === `${ESC}[O`);

	// a few CSI final-byte command codes (ASCII of the command letter)
	check("CSI.SGR is 'm' (0x6d)", CSI.SGR === 0x6d && CSI.SGR === "m".charCodeAt(0));
	check("CSI.CUU is 'A' (0x41)", CSI.CUU === "A".charCodeAt(0));
	check("CSI.ED (erase display) is 'J'", CSI.ED === "J".charCodeAt(0));

	// ---- emitted-sequence drift guards the generators above skipped ----
	// These are exact escape strings the TUI writes to the terminal; a single wrong
	// byte silently breaks cursor positioning, scroll-region reset, or modifier-key
	// input, so pin them like the dec.ts mode-number table.
	check("cursorTo(col) is CSI col G (column-absolute)", cursorTo(5) === `${ESC}[5G` && cursorTo(1) === `${ESC}[1G`);
	check("CURSOR_SAVE / CURSOR_RESTORE are CSI s / u", CURSOR_SAVE === `${ESC}[s` && CURSOR_RESTORE === `${ESC}[u`);
	check("RESET_SCROLL_REGION is CSI r", RESET_SCROLL_REGION === `${ESC}[r`);
	// Kitty keyboard protocol: a typo here silently disables enhanced key reporting.
	check("ENABLE/DISABLE_KITTY_KEYBOARD are CSI >1u / <u", ENABLE_KITTY_KEYBOARD === `${ESC}[>1u` && DISABLE_KITTY_KEYBOARD === `${ESC}[<u`);
	// xterm modifyOtherKeys: >4;2m enables mode 2, >4m resets it.
	check("ENABLE/DISABLE_MODIFY_OTHER_KEYS are CSI >4;2m / >4m", ENABLE_MODIFY_OTHER_KEYS === `${ESC}[>4;2m` && DISABLE_MODIFY_OTHER_KEYS === `${ESC}[>4m`);
	// CURSOR_STYLES drift guard: DECSCUSR param indexes this table (0 and 1 both blink
	// block per the VT spec); the parser's DECSCUSR dispatch depends on it.
	const eq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
	check("CURSOR_STYLES maps DECSCUSR params 0..6 to (style, blinking)", eq(CURSOR_STYLES, [
		{ style: "block", blinking: true }, { style: "block", blinking: true },
		{ style: "block", blinking: false }, { style: "underline", blinking: true },
		{ style: "underline", blinking: false }, { style: "bar", blinking: true },
		{ style: "bar", blinking: false },
	]));

	console.error(`\nsmoke-csi: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
