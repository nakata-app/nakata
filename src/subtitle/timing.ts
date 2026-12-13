/**
 * Reading-speed and line-layout discipline for translated cues.
 *
 * Professional subtitling limits (Netflix-style, widely used industry
 * baseline): max ~17 characters/second reading speed, max 2 lines,
 * max 42 characters per line. Translations that blow past these get
 * flagged for the condense pass instead of silently shipping walls of text.
 *
 * Pure, zero deps.
 */

import type { Cue } from "./types.ts";

export const MAX_CPS = 17;
export const MAX_LINE_CHARS = 42;
export const MAX_LINES = 2;

/** Characters counted for reading speed: line breaks become spaces, all else counts. */
export function countedChars(text: string): number {
	return text.replace(/\n/g, " ").trim().length;
}

/** Characters/second a cue asks of the viewer. Infinity for zero/negative durations. */
export function cps(cue: Cue): number {
	const dur = (cue.endMs - cue.startMs) / 1000;
	if (dur <= 0) return Number.POSITIVE_INFINITY;
	return countedChars(cue.text) / dur;
}

/** Hard budget for a duration: reading speed AND the 2×42 display box. */
export function maxCharsFor(durationMs: number): number {
	const bySpeed = Math.floor((durationMs / 1000) * MAX_CPS);
	return Math.max(0, Math.min(bySpeed, MAX_LINES * MAX_LINE_CHARS));
}

/** True if this text fits the duration without breaking reading-speed rules. */
export function fitsBudget(text: string, durationMs: number): boolean {
	return (
		countedChars(text) <= maxCharsFor(durationMs) && layoutLines(text) !== null
	);
}

/**
 * Break text into ≤2 display lines of ≤42 chars. Prefers a break right after
 * sentence punctuation nearest the midpoint, then the space nearest the
 * midpoint (balanced lines read faster than a long first line). Returns null
 * when the text physically can't fit (caller must condense or re-translate);
 * single words longer than a line are never hyphenated, that's a condense
 * problem, not a layout problem.
 */
export function layoutLines(text: string): string[] | null {
	const flat = text.replace(/\s+/g, " ").trim();
	if (flat.length === 0) return null;
	if (flat.length <= MAX_LINE_CHARS) return [flat];
	if (flat.length > MAX_LINES * MAX_LINE_CHARS + 1) return null; // +1: the swallowed break space

	// Candidate break positions: index AFTER which we break (the space index).
	const candidates: { at: number; score: number }[] = [];
	for (let i = 0; i < flat.length; i++) {
		if (flat[i] !== " ") continue;
		const left = i;
		const right = flat.length - i - 1;
		if (left > MAX_LINE_CHARS || right > MAX_LINE_CHARS) continue;
		const prev = flat[i - 1] ?? "";
		const punctBonus = /[.,!?…:;]/.test(prev) ? 1000 : 0;
		const balance = -Math.abs(left - right); // closer halves → higher score
		candidates.push({ at: i, score: punctBonus + balance });
	}
	if (candidates.length === 0) return null; // e.g. one 50-char word
	candidates.sort((a, b) => b.score - a.score);
	const at = candidates[0]!.at;
	return [flat.slice(0, at), flat.slice(at + 1)];
}

export interface BudgetReport {
	/** Cues whose text exceeds the duration's char budget (need condensing). */
	overBudget: Cue[];
	/** Cues whose text can't be laid out in 2×42 even if speed is fine. */
	unlayoutable: Cue[];
}

/** Scan a whole translated track and report every cue that breaks the rules. */
export function auditBudget(cues: Cue[]): BudgetReport {
	const overBudget: Cue[] = [];
	const unlayoutable: Cue[] = [];
	for (const c of cues) {
		if (countedChars(c.text) > maxCharsFor(c.endMs - c.startMs))
			overBudget.push(c);
		else if (layoutLines(c.text) === null) unlayoutable.push(c);
	}
	return { overBudget, unlayoutable };
}

/** Re-flow every cue's text into final display lines. Cues that can't be laid
 *  out are left untouched (they must already be in the audit report). */
export function applyLayout(cues: Cue[]): Cue[] {
	return cues.map((c) => {
		const lines = layoutLines(c.text);
		return lines ? { ...c, text: lines.join("\n") } : c;
	});
}
