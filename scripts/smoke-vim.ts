#!/usr/bin/env bun
// Smoke test: vim word-motion math (src/tui2/shared/vim.ts). Pure functions, tested directly.

import {
	motionRange,
	wordBack,
	wordEnd,
	wordForward,
} from "../src/tui2/shared/vim.ts";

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
	const A = "foo bar baz"; // 0..10, words at 0,4,8

	// ── w (word forward) ───────────────────────────────────────────────────────
	check("w from 0 -> next word start", wordForward(A, 0, false) === 4);
	check("w from 4 -> next word start", wordForward(A, 4, false) === 8);
	check("w from last word -> end of line", wordForward(A, 8, false) === A.length);

	// ── b (word back) ──────────────────────────────────────────────────────────
	check("b from 8 -> prev word start", wordBack(A, 8, false) === 4);
	check("b from 4 -> first word start", wordBack(A, 4, false) === 0);
	check("b at 0 -> stays 0", wordBack(A, 0, false) === 0);

	// ── e (word end) ───────────────────────────────────────────────────────────
	check("e from 0 -> end of first word", wordEnd(A, 0, false) === 2);
	check("e from 2 -> end of next word", wordEnd(A, 2, false) === 6);

	// ── word vs WORD (punctuation) ───────────────────────────────────────────────
	const P = "a.b cd"; // a0 .1 b2 sp3 c4 d5
	check("w stops at punctuation boundary", wordForward(P, 0, false) === 1);
	check("W skips punctuation (whitespace-only split)", wordForward(P, 0, true) === 4);
	check("E spans the whole WORD", wordEnd(P, 0, true) === 2);

	// ── motionRange (operator d/c targets) ───────────────────────────────────────
	check("dw range deletes through the trailing space", JSON.stringify(motionRange(A, 0, "w")) === JSON.stringify({ from: 0, to: 4 }));
	check("de range is inclusive of the word end", JSON.stringify(motionRange(A, 0, "e")) === JSON.stringify({ from: 0, to: 3 }));
	check("db range is backward (target..cursor)", JSON.stringify(motionRange(A, 8, "b")) === JSON.stringify({ from: 4, to: 8 }));
	check("d$ range runs to end of line", JSON.stringify(motionRange(A, 4, "$")) === JSON.stringify({ from: 4, to: A.length }));
	check("d0 range runs to line start", JSON.stringify(motionRange(A, 4, "0")) === JSON.stringify({ from: 0, to: 4 }));
	check("unsupported motion key -> null", motionRange(A, 0, "z") === null);

	console.error(`\nsmoke-vim: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
