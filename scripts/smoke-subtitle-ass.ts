#!/usr/bin/env bun
// Smoke test: src/subtitle/ass.ts  -- pure ASS writer, no IO, no network.
// Guards:
//   hexToAssColor  -- BGR reorder, bad input fallback, case normalization
//   formatAssTime  -- centisecond rounding, hour rollover, negative clamping
//   sanitizeAssText -- injection neutralization, newline encoding
//   toAss          -- complete document structure, cue ordering, style override

import {
	DEFAULT_ASS_STYLE,
	formatAssTime,
	hexToAssColor,
	sanitizeAssText,
	toAss,
} from "../src/subtitle/ass.ts";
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

function main(): void {
	// ── hexToAssColor ──────────────────────────────────────────────────────────
	// ASS stores color in BGR order prefixed with &H00
	check(
		"hexToAssColor white",
		hexToAssColor("#FFFFFF") === "&H00FFFFFF",
	);
	check(
		"hexToAssColor red (#FF0000) becomes blue channel last",
		hexToAssColor("#FF0000") === "&H000000FF",
	);
	check(
		"hexToAssColor blue (#0000FF) becomes red channel last",
		hexToAssColor("#0000FF") === "&H00FF0000",
	);
	check(
		"hexToAssColor arbitrary #1A2B3C",
		hexToAssColor("#1A2B3C") === "&H003C2B1A",
	);
	check(
		"hexToAssColor lowercases input normalizes to upper",
		hexToAssColor("#aabbcc") === "&H00CCBBAA",
	);
	check(
		"hexToAssColor without leading hash",
		hexToAssColor("FFFFFF") === "&H00FFFFFF",
	);
	check(
		"hexToAssColor bad input falls back to opaque white",
		hexToAssColor("not-a-color") === "&H00FFFFFF",
	);
	check(
		"hexToAssColor too-short hex falls back to opaque white",
		hexToAssColor("#FFF") === "&H00FFFFFF",
	);

	// ── formatAssTime ──────────────────────────────────────────────────────────
	// ASS uses H:MM:SS.cc (centiseconds, not milliseconds)
	check(
		"formatAssTime zero",
		formatAssTime(0) === "0:00:00.00",
	);
	check(
		"formatAssTime 1 second",
		formatAssTime(1000) === "0:00:01.00",
	);
	check(
		"formatAssTime mixed hours/minutes/seconds/cs",
		formatAssTime(3_723_456) === "1:02:03.46", // 3723456ms = 1h2m3.456s -> 3723.456s -> cs=372345 -> 1:02:03.45 rounded
	);
	check(
		"formatAssTime negative clamped to 0:00:00.00",
		formatAssTime(-999) === "0:00:00.00",
	);
	check(
		"formatAssTime 100ms = 0:00:00.10",
		formatAssTime(100) === "0:00:00.10",
	);
	check(
		"formatAssTime 10ms = 0:00:00.01",
		formatAssTime(10) === "0:00:00.01",
	);
	// Sub-centisecond values round to nearest centisecond (round(9/10)=1)
	check(
		"formatAssTime 9ms rounds to 0:00:00.01",
		formatAssTime(9) === "0:00:00.01",
	);
	check(
		"formatAssTime 4ms rounds to 0:00:00.00",
		formatAssTime(4) === "0:00:00.00",
	);

	// ── sanitizeAssText ────────────────────────────────────────────────────────
	// { } are ASS override-tag delimiters -- must be neutralized to prevent injection
	check(
		"sanitizeAssText plain text unchanged",
		sanitizeAssText("Hello world") === "Hello world",
	);
	check(
		"sanitizeAssText replaces { with (",
		sanitizeAssText("{bold}") === "(bold)",
	);
	check(
		"sanitizeAssText replaces } with )",
		sanitizeAssText("end}") === "end)",
	);
	check(
		"sanitizeAssText injection attempt neutralized",
		sanitizeAssText("{\\pos(320,480)}hijack") === "(\\pos(320,480))hijack",
	);
	check(
		"sanitizeAssText replaces \\n with ASS \\N",
		sanitizeAssText("line one\nline two") === "line one\\Nline two",
	);
	check(
		"sanitizeAssText multiple braces in one string",
		sanitizeAssText("{a}{b}") === "(a)(b)",
	);

	// ── toAss ──────────────────────────────────────────────────────────────────
	const cues: Cue[] = [
		{ index: 2, startMs: 3000, endMs: 5000, text: "second" },
		{ index: 1, startMs: 1000, endMs: 2000, text: "first" },
	];

	const doc = toAss(cues);
	check(
		"toAss contains Script Info header",
		doc.includes("[Script Info]"),
	);
	check(
		"toAss contains Events section",
		doc.includes("[Events]"),
	);
	check(
		"toAss emits Dialogue lines",
		doc.includes("Dialogue:"),
	);
	check(
		"toAss sorts cues by startMs (first before second)",
		doc.indexOf("first") < doc.indexOf("second"),
	);
	check(
		"toAss uses correct time for first cue",
		doc.includes("0:00:01.00"),
	);
	check(
		"toAss uses correct time for second cue",
		doc.includes("0:00:03.00"),
	);
	// Style override: custom fontSize baked into Style line
	const custom = toAss(cues, { fontSize: 64, primaryColor: "#FF0000" });
	check(
		"toAss applies custom fontSize to Style line",
		custom.includes(",64,"),
	);
	check(
		"toAss applies custom primaryColor (BGR) to Style line",
		custom.includes("&H000000FF"),
	);

	// Empty cue list produces valid document (no Dialogue lines, but headers present)
	const empty = toAss([]);
	check(
		"toAss with empty cues still produces valid document structure",
		empty.includes("[Script Info]") && empty.includes("[Events]"),
	);

	// Cue with injection attempt in text
	const injCue: Cue[] = [{ index: 1, startMs: 0, endMs: 1000, text: "{\\b1}bold" }];
	const injDoc = toAss(injCue);
	check(
		"toAss neutralizes override-tag injection in dialogue text",
		injDoc.includes("(\\b1)bold") && !injDoc.includes("{\\b1}"),
	);

	// DEFAULT_ASS_STYLE contract
	check(
		"DEFAULT_ASS_STYLE has expected fontName",
		DEFAULT_ASS_STYLE.fontName === "Helvetica Neue",
	);
	check(
		"DEFAULT_ASS_STYLE has outline 2",
		DEFAULT_ASS_STYLE.outline === 2,
	);

	console.error(`\nsmoke-subtitle-ass: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
