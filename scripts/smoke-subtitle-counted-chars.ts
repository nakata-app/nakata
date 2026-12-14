#!/usr/bin/env bun
// Smoke test for countedChars() in src/subtitle/timing.ts. This is the reading-
// speed primitive: cps() and the budget math build on it, so its exact counting
// rule is load-bearing for whether an over-long cue gets flagged vs silently
// shipped. smoke-subtitle.ts imports the OTHER timing exports (cps, maxCharsFor,
// fitsBudget, layoutLines, auditBudget, applyLayout) but NOT countedChars, so a
// per-export-name census surfaced it as a real gap with zero direct coverage.
//
// The contract has two subtleties that distinguish it from layoutLines (which
// uses /\s+/ -> " "): countedChars replaces ONLY "\n" with a space and does NOT
// collapse runs of spaces, then trims the edges. So "a  b" counts as 4 (double
// space kept), and "\r" is neither replaced nor (when internal) trimmed. A
// regression that started collapsing whitespace would under-count and let walls
// of text through the budget gate. Fully hermetic, pure. Pure ASCII (CJK and
// control chars via escapes). Every value was captured with a bun probe first.
//
// Pins: ""->0; "abc"->3; edges trimmed ("  ab  "->2, "\nabc\n"->3); a single
// internal "\n" becomes one space ("a\nb"->3); a run of spaces is NOT collapsed
// ("a  b"->4); only "\n" is normalized, so an internal "\r" survives
// ("a\r\nb"->4); whitespace-only ->0; a CJK pair counts by code units, not
// display width (the function uses .length, not stringWidth) ->2.

import { countedChars } from "../src/subtitle/timing.ts";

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

function main(): void {
	const cr = "\r";
	const cjk = "漢字"; // two CJK chars, each one code unit

	check("empty string counts 0", countedChars("") === 0);
	check("plain ascii counts its length", countedChars("abc") === 3);
	check("leading/trailing spaces are trimmed", countedChars("  ab  ") === 2);
	check("leading/trailing newlines are trimmed", countedChars("\nabc\n") === 3);
	check("a single internal newline becomes one space", countedChars("a\nb") === 3);
	check("runs of spaces are NOT collapsed", countedChars("a  b") === 4);
	check("only newline is normalized, internal CR survives", countedChars(`a${cr}\nb`) === 4);
	check("whitespace-only counts 0", countedChars("  \n  ") === 0);
	check("counts code units, not display width (CJK)", countedChars(cjk) === 2);

	console.error(`\nsmoke-subtitle-counted-chars: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
