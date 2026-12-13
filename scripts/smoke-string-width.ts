#!/usr/bin/env bun
// Smoke test for src/ink/stringWidth.ts: the JS fallback stringWidthJavaScript
// (the non-Bun path, exported test-only) and, through it, its helpers
// needsSegmentation / getEmojiWidth / isZeroWidth. 0 direct coverage before this.
// Pure. Pins: the ASCII fast path (control chars excluded), ANSI stripping, wide
// CJK, the zero-width tables (combining marks, ZW spaces, variation selectors,
// soft hyphen, Indic/Thai combining marks), spacing-vowel exceptions the source
// calls out (Thai SARA AM is width 1, not combining), and emoji widths (flags,
// ZWJ sequences, keycaps). ASCII-only SOURCE on purpose: every non-ASCII test
// string is built with String.fromCodePoint so the file itself stays plain ASCII.

import { stringWidthJavaScript as w } from "../src/termio/stringWidth.ts";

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

const cp = (...points: number[]): string => String.fromCodePoint(...points);

function main(): void {
	// ---- ASCII fast path ----
	check("empty string is width 0", w("") === 0);
	check("plain ASCII counts one cell per char", w("hello") === 5);
	check("a space counts as width 1", w("a b") === 3);
	check("a control char (tab) contributes 0 in the ASCII path", w(`a\tb`) === 2);
	check("a lone control char is width 0", w("\x01") === 0);
	check("a non-string input is width 0", (w as (s: unknown) => number)(null) === 0);

	// ---- ANSI stripping ----
	check("SGR-wrapped text is measured after stripping ANSI", w(`\x1b[31mhi\x1b[0m`) === 2);
	check("an ANSI-only string is width 0", w(`\x1b[0m`) === 0);

	// ---- wide CJK (simple-unicode path, no segmentation) ----
	const cjk = cp(0x4e00); // CJK UNIFIED IDEOGRAPH-4E00, wide
	check("a CJK ideograph is width 2", w(cjk) === 2);
	check("CJK widths sum (two ideographs = 4)", w(cjk + cjk) === 4);
	check("mixed ASCII + CJK sums correctly", w(`a${cjk}b`) === 4);

	// ---- ambiguous-width treated as narrow (Western default) ----
	check("an ambiguous-width char (U+00E9 e-acute) is narrow (1)", w(cp(0x00e9)) === 1);
	// CHARACTERIZATION (flagged divergence, see HANDOFF #18): the JS fallback
	// returns 2 for a BARE U+26A0, because needsSegmentation flags 0x2600-0x27bf
	// and emoji-regex matches it, so getEmojiWidth wins before the
	// eastAsianWidth(ambiguousAsWide:false) path (which would give 1) is reached.
	// This DIVERGES from Bun.stringWidth (=1) and from the module docstring's
	// stated goal of 1. Pinned as-is, not fixed (vendored width logic, layout risk).
	check("bare U+26A0 width: JS fallback returns 2 (diverges from Bun's 1)", w(cp(0x26a0)) === 2);
	check("U+26A0 + VS16 (emoji presentation) is width 2", w(cp(0x26a0, 0xfe0f)) === 2);

	// ---- zero-width characters contribute nothing ----
	// Asserted RELATIVELY: appending a zero-width char must not change the width.
	const zw = (point: number, label: string): void =>
		check(`${label} (U+${point.toString(16)}) adds 0 width`, w(`x${cp(point)}`) === w("x"));
	zw(0x0301, "combining acute accent");
	zw(0x200b, "zero-width space");
	zw(0x200d, "zero-width joiner");
	zw(0xfeff, "BOM / zero-width no-break space");
	zw(0x2060, "word joiner");
	zw(0x00ad, "soft hyphen");
	zw(0xfe0f, "variation selector-16");
	zw(0x094d, "Devanagari virama (Indic combining)");
	zw(0x0e48, "Thai tone mark MAI EK");
	zw(0x0301, "stacked combining mark");
	// C1 controls (0x7f..0x9f): NOT caught by the ASCII fast path (>= 0x7f), so they
	// exercise isZeroWidth's second control arm; pin both edges.
	zw(0x7f, "DEL (C1 low edge)");
	zw(0x9f, "APC (C1 high edge)");
	// Arabic formatting: the 0x600-0x605 range and the standalone 0x6dd are two
	// distinct conditions, both width 0.
	zw(0x600, "Arabic number sign (range arm)");
	zw(0x6dd, "Arabic end-of-ayah (standalone arm)");
	// Indic offset bitmask (cp & 0x7f): only virama (offset 0x4d) was pinned. These
	// hit the other three arms: a sign at block start (offset <= 0x03), a stress sign
	// (0x51..0x57), and a vowel sign (0x62..0x63). A wrong mask boundary would silently
	// mis-width an entire script.
	zw(0x901, "Devanagari candrabindu (Indic offset <= 0x03)");
	zw(0x951, "Devanagari stress sign (Indic offset 0x51)");
	zw(0x962, "Devanagari vowel sign L (Indic offset 0x62)");
	// combining diacritical marks FOR SYMBOLS (0x20d0..0x20ff): a distinct combining
	// block from the 0x0300 one tested above.
	zw(0x20d0, "combining mark for symbols");
	// discrimination: a Devanagari CONSONANT (offset 0x15) sits in the GAP between the
	// sign and vowel arms, so it must NOT be zero-width (guards an over-wide mask).
	check("a Devanagari consonant (offset in the arm gap) is NOT zero-width", w(`x${cp(0x915)}`) > w("x"));

	// ---- spacing-vowel exception the source explicitly calls out ----
	// U+0E33 (Thai SARA AM) is a SPACING vowel: width 1, NOT a zero-width mark.
	check("Thai SARA AM (U+0E33) is a spacing vowel, width 1", w(cp(0x0e33)) === 1);

	// ---- a Devanagari conjunct without ZWJ stays on the simple path ----
	// KA + virama + SSA: base(1) + virama(0) + base(1) = 2 cells.
	check("Devanagari KA+virama+SSA is width 2 (marks zero-width)", w(cp(0x0915, 0x094d, 0x0937)) === 2);

	// ---- emoji (segmentation path) ----
	const grin = cp(0x1f600); // grinning face
	check("a simple emoji is width 2", w(grin) === 2);
	const flagTR = cp(0x1f1f9, 0x1f1f7); // regional indicators T + R
	check("a regional-indicator flag pair is width 2", w(flagTR) === 2);
	const family = cp(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467); // man+ZWJ+woman+ZWJ+girl
	check("a ZWJ emoji sequence collapses to width 2", w(family) === 2);
	const keycap = cp(0x31, 0xfe0f, 0x20e3); // '1' + VS16 + enclosing keycap
	check("a full keycap emoji is width 2", w(keycap) === 2);
	const bareHashVs = cp(0x23, 0xfe0f); // '#' + VS16 WITHOUT the keycap mark
	check("an incomplete keycap ('#'+VS16, no U+20E3) is width 1", w(bareHashVs) === 1);
	// getEmojiWidth arms the '#' case skipped: a LONE regional indicator (count === 1)
	// is width 1 (a pair is 2), and the incomplete-keycap guard also fires for a DIGIT
	// (0x30..0x39) and for '*' (0x2a), not only '#'.
	check("a lone regional indicator is width 1 (not 2)", w(cp(0x1f1e6)) === 1);
	check("an incomplete digit keycap ('1'+VS16) is width 1", w(cp(0x31, 0xfe0f)) === 1);
	check("an incomplete star keycap ('*'+VS16) is width 1", w(cp(0x2a, 0xfe0f)) === 1);

	console.error(`\nsmoke-string-width: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
