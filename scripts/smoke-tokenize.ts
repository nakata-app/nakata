#!/usr/bin/env bun
// Smoke test for src/ink/termio/tokenize.ts: the streaming input tokenizer that
// splits raw terminal bytes into text vs. escape-sequence tokens. 0 coverage before
// this. Pure (no I/O). Pins the state machine boundaries: ground/escape/csi/ss3/osc/
// dcs/apc transitions, two-char + intermediate escapes, double-escape splitting,
// invalid-escape-as-text fallback, cross-feed buffering of incomplete sequences,
// flush() forcing a partial out, reset(), and the X10-mouse opt-in branch (including
// the ESC-in-payload guard that keeps PASTE_END from being swallowed). ASCII-only
// source on purpose: every control byte (ESC, BEL, ST) lives in a \x string literal,
// so the file itself stays plain ASCII and dodges any binary-classification noise.

import { createTokenizer, type Token } from "../src/termio/tokenize.ts";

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
const BEL = "\x07";
const ST = `${ESC}\\`; // String Terminator: ESC + backslash

const eq = (a: unknown, b: unknown): boolean =>
	JSON.stringify(a) === JSON.stringify(b);
const T = (value: string): Token => ({ type: "text", value });
const S = (value: string): Token => ({ type: "sequence", value });
// Feed one string through a FRESH tokenizer and return its tokens.
const feed = (input: string, opts?: { x10Mouse?: boolean }): Token[] =>
	createTokenizer(opts).feed(input);

function main(): void {
	// ---- ground / plain text ----
	check("empty input yields no tokens", eq(feed(""), []));
	check("plain text is a single text token", eq(feed("hello"), [T("hello")]));
	check(
		"text value is preserved exactly (spaces, punctuation)",
		eq(feed("a b, c."), [T("a b, c.")]),
	);

	// ---- single escape sequences ----
	check("CSI cursor-up ESC[A is one sequence", eq(feed(`${ESC}[A`), [S(`${ESC}[A`)]));
	check(
		"CSI with params ESC[1;2H is one sequence",
		eq(feed(`${ESC}[1;2H`), [S(`${ESC}[1;2H`)]),
	);
	check(
		"CSI private-param ESC[?25h is one sequence",
		eq(feed(`${ESC}[?25h`), [S(`${ESC}[?25h`)]),
	);
	check(
		"SS3 ESC O P (F1) is one sequence",
		eq(feed(`${ESC}OP`), [S(`${ESC}OP`)]),
	);
	check(
		"two-char escape ESC c (RIS) is one sequence",
		eq(feed(`${ESC}c`), [S(`${ESC}c`)]),
	);
	check(
		"intermediate escape ESC ( B (charset) is one sequence",
		eq(feed(`${ESC}(B`), [S(`${ESC}(B`)]),
	);
	check(
		"OSC terminated by BEL is one sequence",
		eq(feed(`${ESC}]0;hi${BEL}`), [S(`${ESC}]0;hi${BEL}`)]),
	);
	check(
		"OSC terminated by ST (ESC backslash) is one sequence",
		eq(feed(`${ESC}]0;hi${ST}`), [S(`${ESC}]0;hi${ST}`)]),
	);
	check(
		"DCS terminated by ST is one sequence",
		eq(feed(`${ESC}Pq${ST}`), [S(`${ESC}Pq${ST}`)]),
	);
	check(
		"APC terminated by BEL is one sequence",
		eq(feed(`${ESC}_payload${BEL}`), [S(`${ESC}_payload${BEL}`)]),
	);

	// ---- mixed text + sequences ----
	check(
		"text before a sequence splits into [text, seq]",
		eq(feed(`hello${ESC}[A`), [T("hello"), S(`${ESC}[A`)]),
	);
	check(
		"text after a sequence splits into [seq, text]",
		eq(feed(`${ESC}[Ax`), [S(`${ESC}[A`), T("x")]),
	);
	check(
		"interleaved text/seq/text/seq splits in order",
		eq(feed(`a${ESC}[Ab${ESC}[B`), [
			T("a"),
			S(`${ESC}[A`),
			T("b"),
			S(`${ESC}[B`),
		]),
	);
	check(
		"consecutive sequences emit no empty text between them",
		eq(feed(`${ESC}[A${ESC}[B`), [S(`${ESC}[A`), S(`${ESC}[B`)]),
	);

	// ---- double escape: a lone ESC is emitted, then the next sequence starts ----
	check(
		"ESC ESC c splits into [ESC, ESC c]",
		eq(feed(`${ESC}${ESC}c`), [S(ESC), S(`${ESC}c`)]),
	);

	// ---- invalid escape falls back to text ----
	check(
		"ESC followed by a control byte (ENQ) is treated as text",
		eq(feed(`${ESC}\x05`), [T(`${ESC}\x05`)]),
	);

	// ---- cross-feed buffering: an incomplete sequence is held, not emitted ----
	check("an incomplete CSI (ESC[) yields no tokens", eq(feed(`${ESC}[`), []));
	{
		const t = createTokenizer();
		const first = t.feed(`hello${ESC}[`);
		check(
			"feed splits a complete prefix and buffers the partial sequence",
			eq(first, [T("hello")]) && t.buffer() === `${ESC}[`,
		);
		const second = t.feed("A");
		check(
			"the next feed completes the buffered sequence",
			eq(second, [S(`${ESC}[A`)]),
		);
		check("buffer is empty once the sequence completes", t.buffer() === "");
	}

	// ---- flush() forces a buffered partial out as a sequence ----
	{
		const t = createTokenizer();
		check("feeding only a partial CSI emits nothing", eq(t.feed(`${ESC}[`), []));
		check(
			"flush() forces the incomplete sequence out",
			eq(t.flush(), [S(`${ESC}[`)]),
		);
		check("buffer is cleared after flush", t.buffer() === "");
	}

	// ---- reset() drops a buffered partial ----
	{
		const t = createTokenizer();
		t.feed(`${ESC}[`);
		t.reset();
		check("reset clears the buffer", t.buffer() === "");
		check(
			"after reset, plain text tokenizes cleanly",
			eq(t.feed("hi"), [T("hi")]),
		);
	}

	// ---- X10 mouse opt-in (CSI M + 3 payload bytes) ----
	// Cb=32 (space), Cx=33 ('!'), Cy=33 ('!') -> a valid X10 mouse report.
	const x10 = `${ESC}[M !!`;
	check(
		"x10Mouse:true consumes CSI M + 3 payload bytes as ONE sequence",
		eq(feed(x10, { x10Mouse: true }), [S(x10)]),
	);
	check(
		"x10Mouse default (off) treats CSI M as a bare CSI, payload as text",
		eq(feed(x10), [S(`${ESC}[M`), T(" !!")]),
	);
	check(
		"the X10 branch only fires when M sits exactly at offset 2",
		// SGR mouse (CSI < ... M) reaches M past offset 2, so it stays one normal CSI
		eq(feed(`${ESC}[<0;1;1M`, { x10Mouse: true }), [S(`${ESC}[<0;1;1M`)]),
	);
	{
		// PASTE_END guard: an ESC (0x1b) in a payload slot is < 0x20, so the X10
		// branch must NOT consume it; the bracketed-paste marker stays intact.
		const toks = feed(`${ESC}[M${ESC}[201~`, { x10Mouse: true });
		check(
			"x10Mouse does NOT swallow a following ESC (PASTE_END stays intact)",
			eq(toks, [S(`${ESC}[M`), S(`${ESC}[201~`)]),
		);
	}

	// ---- invalid-byte fallthroughs: a stray control byte aborts the sequence ----
	// Each non-ground state has an "invalid -> treat as text" arm that was never hit:
	// the valid cases above always reached a final byte. A control byte (ENQ 0x05) is
	// outside the param/intermediate/final ranges, so it aborts and the whole run
	// (ESC + selector + the stray byte) re-tokenizes as plain text.
	check("a stray control byte inside CSI aborts to text", eq(feed(`${ESC}[\x05`), [T(`${ESC}[\x05`)]));
	check("a stray control byte after SS3 aborts to text", eq(feed(`${ESC}O\x05`), [T(`${ESC}O\x05`)]));
	check("a stray control byte after an intermediate aborts to text", eq(feed(`${ESC}(\x05`), [T(`${ESC}(\x05`)]));

	// ---- multiple intermediate bytes before the final ----
	// The single-intermediate case (ESC ( B) is pinned; a RUN of intermediates stays in
	// escapeIntermediate (the "more intermediate bytes" arm) until the final byte.
	check("a run of intermediate bytes is one sequence (ESC SP ( B)", eq(feed(`${ESC} (B`), [S(`${ESC} (B`)]));

	// ---- a bare ESC at end of feed buffers, then completes on the next feed ----
	// The pinned cross-feed case buffered ESC[; this buffers just the ESC (escape state)
	// and completes it into a two-char escape on the following feed.
	{
		const t = createTokenizer();
		const first = t.feed(ESC);
		check("a lone trailing ESC buffers and emits nothing", eq(first, []) && t.buffer() === ESC);
		check("the next feed completes the two-char escape", eq(t.feed("c"), [S(`${ESC}c`)]));
	}

	// ---- OSC whose ST terminator is split across two feeds ----
	// The ESC of the ST lands at the end of the first feed (i+1 >= len), so the OSC's
	// ESC-then-ST check can't confirm ST yet; the ESC is buffered and the backslash on
	// the next feed completes the sequence. Without correct buffering the OSC would be
	// truncated or the ST mis-detected.
	{
		const t = createTokenizer();
		const first = t.feed(`${ESC}]0;hi${ESC}`);
		check("an OSC split right before its ST backslash buffers, emits nothing", eq(first, []) && t.buffer() === `${ESC}]0;hi${ESC}`);
		check("the trailing backslash completes the OSC", eq(t.feed("\\"), [S(`${ESC}]0;hi${ST}`)]));
	}

	// ---- X10 mouse report truncated across a feed boundary ----
	// CSI M sits at offset 2 but fewer than 3 payload bytes have arrived, so the X10
	// branch buffers the partial instead of consuming garbage; the missing byte on the
	// next feed completes the 6-byte report as one sequence.
	{
		const t = createTokenizer({ x10Mouse: true });
		const first = t.feed(`${ESC}[M !`);
		check("a truncated X10 report buffers and emits nothing", eq(first, []) && t.buffer() === `${ESC}[M !`);
		check("the final payload byte completes the X10 report", eq(t.feed("!"), [S(`${ESC}[M !!`)]));
	}

	console.error(`\nsmoke-tokenize: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
