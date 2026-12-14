#!/usr/bin/env bun

// Truncation must never split a UTF-16 surrogate pair. A naive slice(0, n) can
// cut an emoji / astral-plane CJK glyph in half, leaving a LONE surrogate that
// serializes to U+FFFD (mojibake fed to the model). Assert both truncators
// (web-fetch sliceCodeUnitsSafe, bash truncateOutput head+tail) leave no lone
// surrogate and stay within the cap.

import { truncateOutput } from "../src/tools/bash.ts";
import { capBuffer } from "../src/tools/bg-process.ts";
import { sliceCodeUnitsSafe } from "../src/tools/web-fetch.ts";

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean) => {
	if (cond) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
};

// A string has a lone surrogate iff encodeURIComponent throws (it rejects
// unpaired surrogates). Round-tripping through it is the canonical check.
function hasLoneSurrogate(s: string): boolean {
	try { encodeURIComponent(s); return false; } catch { return true; }
}

const EMOJI = "😀"; // U+1F600, one surrogate pair (2 code units)

// ── sliceCodeUnitsSafe (web-fetch) ─────────────────────────────────────────
{
	// Build a string whose code-unit boundary at `max` lands INSIDE an emoji:
	// "a".repeat(max-1) + emoji => index max-1 is the high surrogate.
	const max = 10;
	const s = `${"a".repeat(max - 1) + EMOJI}tail`;
	const out = sliceCodeUnitsSafe(s, max);
	check("sliceCodeUnitsSafe: no lone surrogate at boundary", !hasLoneSurrogate(out));
	check("sliceCodeUnitsSafe: stays within cap", out.length <= max);
	// The half emoji must be dropped whole, not kept as a lone high surrogate.
	check("sliceCodeUnitsSafe: drops the half-cut emoji", !out.includes("\ud83d"));
}
{
	// Boundary landing on a clean (non-surrogate) char is untouched.
	const out = sliceCodeUnitsSafe("hello world", 5);
	check("sliceCodeUnitsSafe: clean boundary slices exactly", out === "hello");
}

// Under the cap: returned unchanged.
check("sliceCodeUnitsSafe: short input unchanged", sliceCodeUnitsSafe(`hi${EMOJI}`, 100) === `hi${EMOJI}`);

// ── truncateOutput (bash) head + tail ──────────────────────────────────────
{
	// Emoji straddles the HEAD splice point and another straddles the TAIL
	// splice point. max=20 => half=10.
	const max = 20;
	const head = "x".repeat(9) + EMOJI; // emoji at code units 9-10, head cut at 10
	const mid = "M".repeat(200);
	const tail = EMOJI + "y".repeat(9);
	const s = head + mid + tail;
	const out = truncateOutput(s, max);
	check("truncateOutput: no lone surrogate in head/tail", !hasLoneSurrogate(out));
	check("truncateOutput: emitted the truncation marker", out.includes("output truncated"));
	// Every surrogate that survives must be part of a whole pair (implied by the
	// lone-surrogate check, but assert the emoji is either fully present or fully
	// absent on each side).
	const highs = (out.match(/[\ud800-\udbff]/g) ?? []).length;
	const lows = (out.match(/[\udc00-\udfff]/g) ?? []).length;
	check("truncateOutput: surrogate halves are balanced", highs === lows);
}

// Short input passes through untouched.
check("truncateOutput: short input unchanged", truncateOutput(`small${EMOJI}`, 1000) === `small${EMOJI}`);

// ── capBuffer (bg-process) tail retention ─────────────────────────────
{
	// OUTPUT_CAP_BYTES is 1 MiB code units. Build existing just over the cap so
	// the retained tail's start index lands on the LOW surrogate of an emoji.
	const CAP = 1_048_576;
	// Head padding pushes the emoji so its low surrogate sits exactly at the
	// tail-start boundary (combined.length - CAP).
	const existing = "p".repeat(CAP) + EMOJI + "z".repeat(CAP - 1);
	const out = capBuffer(existing, "");
	check("capBuffer: no lone surrogate in retained tail", !hasLoneSurrogate(out));
	check("capBuffer: retained window within cap", out.length <= CAP);
}
{
	// Under the cap: passes through unchanged (existing + chunk concatenated).
	const out = capBuffer("hi", EMOJI);
	check("capBuffer: under cap concatenates unchanged", out === `hi${EMOJI}`);
}

console.error(`\nsmoke-truncate-surrogate: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
