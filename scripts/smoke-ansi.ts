#!/usr/bin/env bun
// Smoke test for src/ink/termio/ansi.ts: the C0 control-char table, the output
// string constants, the escape-type introducer table, and the isC0 / isEscFinal
// byte classifiers. 0 DIRECT coverage before this (tokenize.ts uses these but never
// asserts them). Pure. Pins the ECMA-48 byte values exactly, the classifier edges,
// and the cross-consistency between the numeric table and the string constants.
// ASCII-only source (control bytes appear only inside \x string literals).

import {
	BEL,
	C0,
	ESC,
	ESC_TYPE,
	isC0,
	isEscFinal,
	SEP,
} from "../src/termio/ansi.ts";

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
	// ---- C0 control-char numeric table (key members) ----
	check("C0.NUL is 0x00", C0.NUL === 0x00);
	check("C0.BEL is 0x07", C0.BEL === 0x07);
	check("C0.BS is 0x08", C0.BS === 0x08);
	check("C0.HT (tab) is 0x09", C0.HT === 0x09);
	check("C0.LF is 0x0a", C0.LF === 0x0a);
	check("C0.CR is 0x0d", C0.CR === 0x0d);
	check("C0.ESC is 0x1b", C0.ESC === 0x1b);
	check("C0.US (last C0) is 0x1f", C0.US === 0x1f);
	check("C0.DEL is 0x7f", C0.DEL === 0x7f);

	// ---- output string constants ----
	check("ESC string is the ESC byte", ESC === "\x1b" && ESC.charCodeAt(0) === C0.ESC);
	check("BEL string is the BEL byte", BEL === "\x07" && BEL.charCodeAt(0) === C0.BEL);
	check("SEP is a semicolon", SEP === ";");

	// ---- escape-type introducer table (byte after ESC), cross-checked to ASCII ----
	check("ESC_TYPE.CSI is '[' (0x5b)", ESC_TYPE.CSI === 0x5b && ESC_TYPE.CSI === "[".charCodeAt(0));
	check("ESC_TYPE.OSC is ']' (0x5d)", ESC_TYPE.OSC === 0x5d && ESC_TYPE.OSC === "]".charCodeAt(0));
	check("ESC_TYPE.DCS is 'P' (0x50)", ESC_TYPE.DCS === 0x50 && ESC_TYPE.DCS === "P".charCodeAt(0));
	check("ESC_TYPE.APC is '_' (0x5f)", ESC_TYPE.APC === 0x5f && ESC_TYPE.APC === "_".charCodeAt(0));
	check("ESC_TYPE.PM is '^' (0x5e)", ESC_TYPE.PM === 0x5e && ESC_TYPE.PM === "^".charCodeAt(0));
	check("ESC_TYPE.SOS is 'X' (0x58)", ESC_TYPE.SOS === 0x58 && ESC_TYPE.SOS === "X".charCodeAt(0));
	check("ESC_TYPE.ST is backslash (0x5c)", ESC_TYPE.ST === 0x5c && ESC_TYPE.ST === "\\".charCodeAt(0));

	// ---- isC0: control bytes (0x00-0x1f) plus DEL (0x7f) ----
	check("isC0 true at low edge 0x00", isC0(0x00) === true);
	check("isC0 true at high C0 edge 0x1f", isC0(0x1f) === true);
	check("isC0 true for BEL (0x07)", isC0(0x07) === true);
	check("isC0 true for ESC (0x1b)", isC0(0x1b) === true);
	check("isC0 true for DEL (0x7f)", isC0(0x7f) === true);
	check("isC0 false at first printable 0x20 (space)", isC0(0x20) === false);
	check("isC0 false for 'A' (0x41)", isC0(0x41) === false);
	check("isC0 false at 0x7e (~)", isC0(0x7e) === false);
	check("isC0 false at 0x80 (above DEL)", isC0(0x80) === false);

	// ---- isEscFinal: 0x30..0x7e ----
	check("isEscFinal true at low edge 0x30 ('0')", isEscFinal(0x30) === true);
	check("isEscFinal true at high edge 0x7e ('~')", isEscFinal(0x7e) === true);
	check("isEscFinal true for a letter 'c' (0x63)", isEscFinal(0x63) === true);
	check("isEscFinal false just below (0x2f '/')", isEscFinal(0x2f) === false);
	check("isEscFinal false at 0x7f (DEL)", isEscFinal(0x7f) === false);
	check("isEscFinal false for ESC (0x1b)", isEscFinal(0x1b) === false);

	// ---- the two classifiers are disjoint (no byte is both C0 and an esc-final) ----
	{
		let overlap = false;
		for (let b = 0; b <= 0x7f; b++) {
			if (isC0(b) && isEscFinal(b)) overlap = true;
		}
		check("isC0 and isEscFinal never overlap over 0x00-0x7f", overlap === false);
	}

	console.error(`\nsmoke-ansi: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

await main();
