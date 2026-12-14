/**
 * SRT + WebVTT parsing/serialization for the subtitle engine.
 *
 * Edge-case-first: BOM, CRLF, missing/garbage indices, malformed timestamps,
 * overlapping cues, zero/negative durations and stray blank lines are all
 * handled, bad cues are skipped and reported in `errors`, never thrown.
 *
 * Diagnostics are anglicized to match svelka's tool messages.
 */

import type { Cue, ParseResult } from "./types.ts";

/** "01:02:03,456" (SRT) or "01:02:03.456" / "02:03.456" (VTT) → ms. NaN if invalid. */
export function parseTimestamp(raw: string): number {
	const m = raw
		.trim()
		.match(/^(?:(\d{1,3}):)?(\d{1,2}):(\d{1,2})[,.](\d{1,3})$/);
	if (!m) return Number.NaN;
	const h = m[1] ? Number.parseInt(m[1], 10) : 0;
	const min = Number.parseInt(m[2]!, 10);
	const s = Number.parseInt(m[3]!, 10);
	const ms = Number.parseInt(m[4]!.padEnd(3, "0"), 10);
	if (min > 59 || s > 59) return Number.NaN;
	return ((h * 60 + min) * 60 + s) * 1000 + ms;
}

/** ms → "01:02:03,456". Clamps negatives to 0 (a cue can't start before the video). */
export function formatTimestamp(ms: number, sep: "," | "." = ","): string {
	const t = Math.max(0, Math.round(ms));
	const h = Math.floor(t / 3_600_000);
	const m = Math.floor((t % 3_600_000) / 60_000);
	const s = Math.floor((t % 60_000) / 1000);
	const frac = t % 1000;
	const pad = (n: number, w: number) => String(n).padStart(w, "0");
	return `${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)}${sep}${pad(frac, 3)}`;
}

/** Strip UTF-8 BOM and normalize CRLF/CR to LF. */
function normalize(input: string): string {
	return input.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
}

/**
 * Parse SRT content. Tolerates: missing index lines, non-sequential indices,
 * extra blank lines between cues, and timestamp lines with position cruft
 * after the arrow. Cues with broken timestamps or no text are skipped with
 * an error entry. Overlaps and non-positive durations parse fine but are
 * reported so the caller can decide.
 */
export function parseSrt(input: string): ParseResult {
	const cues: Cue[] = [];
	const errors: string[] = [];
	// Split into blocks on one-or-more blank lines.
	const blocks = normalize(input)
		.split(/\n{2,}/)
		.map((b) => b.trim())
		.filter((b) => b.length > 0);

	for (const block of blocks) {
		const lines = block.split("\n");
		// Find the timestamp line: usually line 0 or 1 (after an index line).
		const tsLineIdx = lines.findIndex((l) => l.includes("-->"));
		if (tsLineIdx === -1) {
			errors.push(`cue skipped: no timestamp line ("${lines[0]?.slice(0, 40)}…")`);
			continue;
		}
		const tsLine = lines[tsLineIdx]!;
		const [rawStart, rawRest] = tsLine.split("-->");
		// VTT-style cue settings ("align:start position:0%") may trail the end time.
		const rawEnd = (rawRest ?? "").trim().split(/\s+/)[0] ?? "";
		const startMs = parseTimestamp(rawStart ?? "");
		const endMs = parseTimestamp(rawEnd);
		if (Number.isNaN(startMs) || Number.isNaN(endMs)) {
			errors.push(`cue skipped: bad timestamp ("${tsLine.trim().slice(0, 60)}")`);
			continue;
		}
		const text = lines
			.slice(tsLineIdx + 1)
			.join("\n")
			.trim();
		if (!text) {
			errors.push(`cue skipped: empty text (${formatTimestamp(startMs)})`);
			continue;
		}
		if (endMs <= startMs) {
			errors.push(
				`zero/negative duration: ${formatTimestamp(startMs)} --> ${formatTimestamp(endMs)}`,
			);
		}
		cues.push({ index: cues.length + 1, startMs, endMs, text });
	}

	// Overlap detection over the parsed, time-ordered view.
	const ordered = cues.toSorted((a, b) => a.startMs - b.startMs);
	for (let i = 1; i < ordered.length; i++) {
		if (ordered[i]!.startMs < ordered[i - 1]!.endMs) {
			errors.push(
				`overlapping cues: block at ${formatTimestamp(ordered[i - 1]!.startMs)} not finished when ${formatTimestamp(ordered[i]!.startMs)} starts`,
			);
		}
	}

	return { cues, errors };
}

/**
 * Parse WebVTT content into the same Cue model. Header, NOTE/STYLE/REGION
 * blocks and cue ids are recognized and skipped; timestamps use "." and may
 * omit the hour part.
 */
export function parseVtt(input: string): ParseResult {
	const text = normalize(input);
	if (!/^WEBVTT/.test(text.trimStart())) {
		return { cues: [], errors: ["no WEBVTT header, not a VTT file"] };
	}
	const body = text.replace(/^\s*WEBVTT[^\n]*\n?/, "");
	const errors: string[] = [];
	const blocks = body
		.split(/\n{2,}/)
		.map((b) => b.trim())
		.filter((b) => b.length > 0)
		// NOTE/STYLE/REGION metadata blocks are legal VTT, skip, not an error.
		.filter((b) => !/^(NOTE|STYLE|REGION)\b/.test(b));

	const joined = blocks.join("\n\n");
	const r = parseSrt(joined); // same block shape: [id?] timestamp line, text lines
	errors.push(...r.errors);
	return { cues: r.cues, errors };
}

/** Auto-detect VTT vs SRT and parse. */
export function parseSubtitles(input: string): ParseResult {
	return /^﻿?\s*WEBVTT/.test(input) ? parseVtt(input) : parseSrt(input);
}

/** Serialize cues to SRT. Re-numbers sequentially in time order. */
export function serializeSrt(cues: Cue[]): string {
	const ordered = cues.toSorted((a, b) => a.startMs - b.startMs);
	return ordered
		.map(
			(c, i) =>
				`${i + 1}\n${formatTimestamp(c.startMs)} --> ${formatTimestamp(c.endMs)}\n${c.text}\n`,
		)
		.join("\n");
}
