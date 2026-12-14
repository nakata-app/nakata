#!/usr/bin/env bun
// Branch coverage for src/subtitle/timing.ts layoutLines + the null paths it
// feeds into fitsBudget and auditBudget. smoke-subtitle.ts already imports these
// (so a per-export-name census marks them "covered"), but it only exercises the
// happy paths: a short single line, one balanced two-line split, and the
// over-cap mega-word null. The function's DOCUMENTED headline feature, "prefers
// a break right after sentence punctuation", and three distinct branches had
// zero assertions. A regression in any of them would ship silently:
//   - layoutLines("") / whitespace-only -> null (empty-after-flatten guard)
//   - an in-range word with no break point (len 50, >42, <=85) -> null. This is
//     a DIFFERENT null branch than the tested 90-char case (which is rejected by
//     the length cap before the candidate scan even runs).
//   - the exact length cap: 85 chars (2x42 + the swallowed break space) still
//     lays out; 86 is null even though it contains a usable space.
//   - punctuation preference: when a break right after ".,!?...:;" is valid, it
//     wins over a more balanced break elsewhere (punctBonus = 1000 >> balance).
//   - balance preference: with no punctuation, the most balanced valid split wins.
//   - fitsBudget's second conjunct: text inside the reading-speed budget but
//     unlayoutable must still return false (only the speed conjunct was tested).
//   - auditBudget's else-if: an over-budget cue is never also counted as
//     unlayoutable (over-budget short-circuits), while an in-speed-but-
//     unlayoutable cue lands in unlayoutable.
//
// Every pinned value was captured with a bun probe against the real module
// first. Fully hermetic, pure, no source change. ASCII-only (cue text is ASCII).

import {
	auditBudget,
	countedChars,
	fitsBudget,
	layoutLines,
	MAX_LINE_CHARS,
	MAX_LINES,
	maxCharsFor,
} from "../src/subtitle/timing.ts";
import type { Cue } from "../src/subtitle/types.ts";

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

const J = (x: unknown): string => JSON.stringify(x);

function main(): void {
	// ── layoutLines null paths (three distinct branches) ──────────────────────
	check("layoutLines empty string -> null", layoutLines("") === null);
	check("layoutLines whitespace-only -> null (flattens to empty)", layoutLines("   \n\t ") === null);
	// In-range (>42, <=85) but a single unbreakable word: the candidate scan finds
	// no space, so it returns null AFTER the cap check, not at it. Distinct branch
	// from the over-cap 90-char word smoke-subtitle already pins.
	const word50 = "x".repeat(50);
	check("layoutLines in-range word with no break point -> null", layoutLines(word50) === null);

	// ── exact length cap (2*42 + 1 swallowed break space = 85) ────────────────
	const fit85 = `${"a".repeat(MAX_LINE_CHARS)} ${"b".repeat(MAX_LINE_CHARS)}`; // length 85
	check("layoutLines fills the exact 85-char cap into two full lines", J(layoutLines(fit85)) === J(["a".repeat(MAX_LINE_CHARS), "b".repeat(MAX_LINE_CHARS)]));
	const over86 = `${"a".repeat(MAX_LINE_CHARS + 1)} ${"b".repeat(MAX_LINE_CHARS)}`; // length 86, has a space
	check("layoutLines rejects 86 chars on the length cap before scanning the space", layoutLines(over86) === null);

	// ── candidate filter: a break whose half exceeds the line width is dropped ──
	// Within the cap (<=85) and WITH a usable space, but the only space leaves one
	// half wider than MAX_LINE_CHARS (left=45). The candidate loop runs (unlike the
	// no-space word) and is NOT rejected by the length cap (unlike the 86 case);
	// the `left > MAX_LINE_CHARS || right > MAX_LINE_CHARS` filter discards the lone
	// candidate, so it falls to the empty-candidates null. That filter is the only
	// guard stopping an over-width line from being emitted; drop it and this would
	// return a 45-char first line.
	const edgeSpace = `${"a".repeat(MAX_LINE_CHARS + 3)} ${"b".repeat(38)}`; // length 84, lone space at 45
	check("layoutLines returns null when the only break leaves an over-width half", layoutLines(edgeSpace) === null);
	// And the filter is selective, not all-or-nothing: a too-edge space is dropped
	// while a valid interior space in the same string still produces a legal split
	// with both lines within the width.
	const mixed = `${"a".repeat(40)} ${"b".repeat(40)} c`; // length 83, spaces at 40 (valid) and 81 (left>42)
	const ml = layoutLines(mixed);
	check("layoutLines drops the over-width candidate but keeps a valid interior break", J(ml) === J(["a".repeat(40), `${"b".repeat(40)} c`]) && Array.isArray(ml) && ml.every((l) => l.length <= MAX_LINE_CHARS));

	// ── punctuation preference (the documented headline feature) ──────────────
	// "Stop right here." is 16 chars; the balanced midpoint is ~28. The break is
	// taken right after the period anyway, proving punctBonus overrides balance.
	const punct = "Stop right here. Then continue along the rest of this li";
	const pl = layoutLines(punct);
	check("layoutLines breaks right after sentence punctuation", J(pl) === J(["Stop right here.", "Then continue along the rest of this li"]));
	check("punctuation break wins over balance (first line ends in '.')", Array.isArray(pl) && pl[0]!.endsWith("."));
	check("punctuation break is NOT the balanced one (first line far from midpoint)", Array.isArray(pl) && pl[0]!.length === 16 && Math.abs(pl[0]!.length - pl[1]!.length) > 10);

	// ── balance preference (no punctuation: most balanced valid split wins) ────
	const bal = "alpha beta gamma delta epsilon zeta eta theta iota kapp"; // length 55, no punctuation
	const bl = layoutLines(bal);
	check("layoutLines picks the most balanced split when no punctuation", J(bl) === J(["alpha beta gamma delta epsilon", "zeta eta theta iota kapp"]));
	check("balanced split keeps both lines within the width", Array.isArray(bl) && bl.length === MAX_LINES && bl.every((l) => l.length <= MAX_LINE_CHARS));

	// ── fitsBudget second conjunct: in-speed but unlayoutable -> false ────────
	const word = "y".repeat(50);
	check("fitsBudget word IS within the reading-speed budget", countedChars(word) <= maxCharsFor(60000));
	check("fitsBudget still false because the text is unlayoutable", fitsBudget(word, 60000) === false);

	// ── auditBudget split + else-if exclusivity ───────────────────────────────
	const over = { index: 10, startMs: 0, endMs: 1000, text: "z".repeat(50) }; // over-budget AND unlayoutable
	const unlay = { index: 20, startMs: 0, endMs: 60000, text: "y".repeat(50) }; // in-speed but unlayoutable
	const okOver = { index: 30, startMs: 0, endMs: 1000, text: "way too many characters to read inside a single second of time" }; // over-budget, layoutable
	const cues: Cue[] = [over, unlay, okOver];
	const rep = auditBudget(cues);
	check("auditBudget over-budget cue counted in overBudget", rep.overBudget.map((c) => c.index).includes(10));
	check("auditBudget over-budget+unlayoutable cue is NOT double-counted in unlayoutable", !rep.unlayoutable.map((c) => c.index).includes(10));
	check("auditBudget in-speed-but-unlayoutable cue lands in unlayoutable", J(rep.unlayoutable.map((c) => c.index)) === J([20]));
	check("auditBudget layoutable over-budget cue counted in overBudget", rep.overBudget.map((c) => c.index).includes(30));

	console.error(`\nsmoke-subtitle-layout: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
