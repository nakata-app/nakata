#!/usr/bin/env bun
// Smoke test: the subtitle format core (src/subtitle/{srt,timing}.ts), pure,
// deterministic parsing/serialization + reading-speed/layout discipline. No IO,
// no network, no provider. First wave of the /subtitle port (asr/download/
// translate/mux land later); guards the edge-case-first parser contract.

import {
	formatTimestamp,
	parseSrt,
	parseSubtitles,
	parseTimestamp,
	parseVtt,
	serializeSrt,
} from "../src/subtitle/srt.ts";
import {
	applyLayout,
	auditBudget,
	cps,
	fitsBudget,
	layoutLines,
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

function main(): void {
	// ── parseTimestamp ────────────────────────────────────────────────────────
	check("parseTimestamp SRT comma form", parseTimestamp("01:02:03,456") === 3_723_456);
	check("parseTimestamp VTT dot form", parseTimestamp("01:02:03.456") === 3_723_456);
	check("parseTimestamp hourless VTT form", parseTimestamp("02:03.456") === 123_456);
	check("parseTimestamp pads short ms field", parseTimestamp("00:00:01,5") === 1_500);
	check("parseTimestamp rejects minutes > 59", Number.isNaN(parseTimestamp("00:61:00,000")));
	check("parseTimestamp rejects seconds > 59", Number.isNaN(parseTimestamp("00:00:61,000")));
	check("parseTimestamp rejects garbage", Number.isNaN(parseTimestamp("hello")));
	check("parseTimestamp accepts the 59 boundary (guards the > 59 off-by-one)", parseTimestamp("00:59:59,000") === 3_599_000);
	check("parseTimestamp reads the 3-digit hour form", parseTimestamp("100:00:00,000") === 360_000_000);

	// ── formatTimestamp ───────────────────────────────────────────────────────
	check("formatTimestamp pads + uses comma", formatTimestamp(3_723_456) === "01:02:03,456");
	check("formatTimestamp dot separator", formatTimestamp(1_500, ".") === "00:00:01.500");
	check("formatTimestamp clamps negatives to 0", formatTimestamp(-5) === "00:00:00,000");
	check("formatTimestamp zero-pads a sub-10ms frac to 3 digits", formatTimestamp(5) === "00:00:00,005");
	check("formatTimestamp zero-pads a sub-100ms frac to 3 digits", formatTimestamp(50) === "00:00:00,050");
	check("formatTimestamp pads the frac alongside a non-zero second", formatTimestamp(1005) === "00:00:01,005");
	check("format then parse round-trips at a leading-zero frac", parseTimestamp(formatTimestamp(5)) === 5);

	// ── parseSrt ──────────────────────────────────────────────────────────────
	const basic = parseSrt("1\n00:00:01,000 --> 00:00:02,000\nHello\n\n2\n00:00:03,000 --> 00:00:04,000\nWorld");
	check("parseSrt reads two cues", basic.cues.length === 2 && basic.errors.length === 0);
	check("parseSrt keeps text", basic.cues[0]?.text === "Hello" && basic.cues[1]?.text === "World");
	check("parseSrt computes ms", basic.cues[0]?.startMs === 1000 && basic.cues[0]?.endMs === 2000);

	// index-less block (timestamp on line 0) still parses
	const noIdx = parseSrt("00:00:01,000 --> 00:00:02,000\nNo index here");
	check("parseSrt tolerates a missing index line", noIdx.cues.length === 1 && noIdx.cues[0]?.text === "No index here");

	// BOM + CRLF normalization
	const bomCrlf = parseSrt("﻿1\r\n00:00:01,000 --> 00:00:02,000\r\nBom line");
	check("parseSrt strips BOM and CRLF", bomCrlf.cues.length === 1 && bomCrlf.cues[0]?.text === "Bom line");

	// bad timestamp → skipped + reported, good cue still read
	const bad = parseSrt("1\n00:00:01,000 --> oops\nbad\n\n2\n00:00:03,000 --> 00:00:04,000\ngood");
	check("parseSrt skips a bad-timestamp cue", bad.cues.length === 1 && bad.cues[0]?.text === "good");
	check("parseSrt reports the bad-timestamp error", bad.errors.some((e) => e.includes("bad timestamp")));

	// empty-text cue skipped
	const empty = parseSrt("1\n00:00:01,000 --> 00:00:02,000\n   ");
	check("parseSrt skips an empty-text cue", empty.cues.length === 0 && empty.errors.some((e) => e.includes("empty text")));

	// zero/negative duration is reported but kept
	const zero = parseSrt("1\n00:00:02,000 --> 00:00:01,000\nbackwards");
	check("parseSrt reports zero/negative duration", zero.cues.length === 1 && zero.errors.some((e) => e.includes("negative duration")));

	// overlap detection
	const overlap = parseSrt("1\n00:00:01,000 --> 00:00:05,000\nA\n\n2\n00:00:03,000 --> 00:00:06,000\nB");
	check("parseSrt detects overlapping cues", overlap.cues.length === 2 && overlap.errors.some((e) => e.includes("overlapping")));

	// Back-to-back cues (one ends exactly when the next starts) are NOT an
	// overlap: the check is strict `start < prevEnd`. Real subtitle tracks chain
	// cues at the same boundary constantly; flipping `<` to `<=` would flood every
	// well-formed file with false overlap errors. The case above only used a
	// strictly-interior overlap, so it never exercised this boundary.
	const touching = parseSrt("1\n00:00:01,000 --> 00:00:02,000\nA\n\n2\n00:00:02,000 --> 00:00:03,000\nB");
	check("parseSrt does NOT flag back-to-back cues (end == next start)", touching.cues.length === 2 && !touching.errors.some((e) => e.includes("overlap")));

	// Overlap is detected over a TIME-ORDERED view, not the input order: with the
	// later-starting cue listed first, the scan still catches the overlap AND the
	// message names the earlier-starting block ("not finished when ... starts").
	// Drop the internal sort and the message would name the blocks backwards (a
	// later block "not finished" when an earlier one starts). The returned cues
	// array, however, must preserve INPUT order (the sort is view-only).
	const rev = parseSrt("1\n00:00:05,000 --> 00:00:09,000\nLate\n\n2\n00:00:01,000 --> 00:00:07,000\nEarly");
	check("parseSrt detects overlap across input order and names the earlier block first", rev.errors.some((e) => e.includes("block at 00:00:01,000 not finished when 00:00:05,000 starts")));
	check("parseSrt preserves input order in .cues (the time sort is overlap-view only)", rev.cues[0]?.text === "Late" && rev.cues[1]?.text === "Early");

	// ── parseVtt ──────────────────────────────────────────────────────────────
	const vtt = parseVtt("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nVtt line\n\nNOTE skip me\n\n00:00:03.000 --> 00:00:04.000\nSecond");
	check("parseVtt reads cues and skips NOTE blocks", vtt.cues.length === 2 && vtt.cues[0]?.text === "Vtt line");
	check("parseVtt rejects a non-VTT input", parseVtt("1\n00:00:01,000 --> 00:00:02,000\nx").errors.some((e) => e.includes("WEBVTT")));
	check("parseSubtitles auto-detects VTT", parseSubtitles("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nauto").cues.length === 1);
	check("parseSubtitles auto-detects SRT", parseSubtitles("1\n00:00:01,000 --> 00:00:02,000\nauto").cues.length === 1);

	// VTT real-world quirks: a cue-id line before the timestamp, cue settings after
	// the end time, and a multi-line cue body.
	const vttRich = parseVtt("WEBVTT\n\nintro-1\n00:00:01.000 --> 00:00:02.000 align:start position:10%\nHello there\n\n00:00:03.000 --> 00:00:04.500\nLine one\nLine two");
	check("parseVtt ignores a cue-id line (uses the text, not the id)", vttRich.cues.length === 2 && vttRich.cues[0]?.text === "Hello there");
	check("parseVtt strips cue settings after the end time", vttRich.cues[0]?.startMs === 1000 && vttRich.cues[0]?.endMs === 2000);
	check("parseVtt keeps a multi-line cue body", vttRich.cues[1]?.text === "Line one\nLine two");

	// ── serializeSrt + round-trip ─────────────────────────────────────────────
	const cues: Cue[] = [
		{ index: 9, startMs: 3000, endMs: 4000, text: "second" },
		{ index: 4, startMs: 1000, endMs: 2000, text: "first" },
	];
	const ser = serializeSrt(cues);
	check("serializeSrt re-numbers in time order", ser.startsWith("1\n00:00:01,000 --> 00:00:02,000\nfirst"));
	check("serializeSrt orders by start time (second cue is #2)", ser.includes("2\n00:00:03,000 --> 00:00:04,000\nsecond"));
	const round = parseSrt(ser);
	check("round-trip preserves cue count + text", round.cues.length === 2 && round.cues[0]?.text === "first" && round.cues[1]?.text === "second");

	// ── timing ────────────────────────────────────────────────────────────────
	check("cps is Infinity for zero duration", cps({ index: 1, startMs: 1000, endMs: 1000, text: "x" }) === Number.POSITIVE_INFINITY);
	check("cps computes chars/sec", cps({ index: 1, startMs: 0, endMs: 2000, text: "abcdefghij" }) === 5); // 10 chars / 2s
	check("maxCharsFor honors the 2x42 box cap", maxCharsFor(1_000_000) === 84);
	check("maxCharsFor honors reading speed for short cues", maxCharsFor(1000) === 17);
	check("fitsBudget true for a short cue", fitsBudget("hi there", 5000));
	check("fitsBudget false when over reading speed", !fitsBudget("this is a very long line of text that nobody could read", 1000));

	// layoutLines: short stays one line; long balances into two; unfittable → null
	check("layoutLines keeps a short line single", JSON.stringify(layoutLines("short line")) === JSON.stringify(["short line"]));
	const two = layoutLines("the quick brown fox jumps over the lazy dog and then keeps running");
	check("layoutLines splits a long line into two", Array.isArray(two) && two!.length === 2);
	check("layoutLines respects max line width", Array.isArray(two) && two!.every((l) => l.length <= 42));
	check("layoutLines returns null for one unbreakable mega-word", layoutLines("x".repeat(90)) === null);

	// auditBudget + applyLayout
	const trackOver: Cue[] = [{ index: 1, startMs: 0, endMs: 1000, text: "way too many characters to read inside a single second of screen time" }];
	check("auditBudget flags an over-budget cue", auditBudget(trackOver).overBudget.length === 1);
	const trackOk: Cue[] = [{ index: 1, startMs: 0, endMs: 6000, text: "the quick brown fox jumps over the lazy dog now" }];
	const laid = applyLayout(trackOk);
	check("applyLayout joins the reflowed display lines with a newline (exact)", laid[0]?.text === "the quick brown fox jumps\nover the lazy dog now");
	check("applyLayout leaves an unlayoutable cue untouched", applyLayout([{ index: 1, startMs: 0, endMs: 6000, text: "x".repeat(90) }])[0]?.text === "x".repeat(90));

	console.error(`\nsmoke-subtitle: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
