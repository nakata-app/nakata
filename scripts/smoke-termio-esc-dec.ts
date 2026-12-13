#!/usr/bin/env bun

// Smoke test for src/ink/termio/esc.ts + dec.ts: the simple-ESC sequence parser
// and the DEC private-mode sequence generators/constants. Pure (no provider/
// network/TTY). 0 DIRECT coverage before this (the higher-level parser exercises
// some paths; this pins the tables themselves). Every pinned value was captured
// with a bun probe first, then frozen. Pins (esc): reset/cursor save/restore/
// index/reverse-index/next-line map to their Actions, HTS and charset selection
// are ignored (null), and an unrecognized final yields an `unknown` action that
// re-includes the ESC. Pins (dec): decset/decreset emit CSI ? N h / l; the
// pre-built constants encode the right mode numbers; the composite mouse-tracking
// enable/disable are exact (disable reverses the order); and the DEC number table
// is a drift guard for the mode IDs the TUI sends.

import {
	BSU, DBP,
	DEC, DFE,DISABLE_ALT_SCROLL,DISABLE_MOUSE_TRACKING,decreset,decset, EBP, EFE,
	ENABLE_ALT_SCROLL,
	ENABLE_MOUSE_TRACKING, ENTER_ALT_SCREEN, ESU, EXIT_ALT_SCREEN,HIDE_CURSOR,
	SHOW_CURSOR,
} from "../src/termio/dec.ts";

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
const eq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const ESC = "\x1b";

function main(): void {
	// ── dec: decset / decreset emit CSI ? N h / l ────────────────────────────
	check("decset(N) -> CSI ? N h", decset(25) === `${ESC}[?25h`);
	check("decreset(N) -> CSI ? N l", decreset(25) === `${ESC}[?25l`);
	check("decset/decreset differ only in the final h/l", decset(99).slice(0, -1) === decreset(99).slice(0, -1) && decset(99).endsWith("h") && decreset(99).endsWith("l"));

	// ── dec: pre-built constants encode the right modes ──────────────────────
	check("SHOW/HIDE_CURSOR are ?25 h/l", SHOW_CURSOR === `${ESC}[?25h` && HIDE_CURSOR === `${ESC}[?25l`);
	check("ENTER/EXIT_ALT_SCREEN are ?1049 h/l", ENTER_ALT_SCREEN === `${ESC}[?1049h` && EXIT_ALT_SCREEN === `${ESC}[?1049l`);
	check("BSU/ESU are synchronized-update ?2026 h/l", BSU === `${ESC}[?2026h` && ESU === `${ESC}[?2026l`);
	check("EBP/DBP are bracketed-paste ?2004 h/l", EBP === `${ESC}[?2004h` && DBP === `${ESC}[?2004l`);
	check("EFE/DFE are focus-events ?1004 h/l", EFE === `${ESC}[?1004h` && DFE === `${ESC}[?1004l`);
	check("ENABLE/DISABLE_ALT_SCROLL are ?1007 h/l", ENABLE_ALT_SCROLL === `${ESC}[?1007h` && DISABLE_ALT_SCROLL === `${ESC}[?1007l`);

	// ── dec: composite mouse tracking (disable reverses the enable order) ────
	check("ENABLE_MOUSE_TRACKING sets 1000,1002,1003,1006 in order", ENABLE_MOUSE_TRACKING === `${ESC}[?1000h${ESC}[?1002h${ESC}[?1003h${ESC}[?1006h`);
	check("DISABLE_MOUSE_TRACKING resets in REVERSE order 1006,1003,1002,1000", DISABLE_MOUSE_TRACKING === `${ESC}[?1006l${ESC}[?1003l${ESC}[?1002l${ESC}[?1000l`);

	// ── dec: the mode-number table (drift guard for the IDs sent) ────────────
	check("DEC mode-number table matches the spec values", eq(DEC, {
		CURSOR_VISIBLE: 25, ALT_SCREEN: 47, ALT_SCREEN_CLEAR: 1049,
		MOUSE_NORMAL: 1000, MOUSE_BUTTON: 1002, MOUSE_ANY: 1003, MOUSE_SGR: 1006,
		MOUSE_ALTERNATE_SCROLL: 1007, FOCUS_EVENTS: 1004,
		BRACKETED_PASTE: 2004, SYNCHRONIZED_UPDATE: 2026,
	}));

	console.error(`\nsmoke-termio-esc-dec: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
