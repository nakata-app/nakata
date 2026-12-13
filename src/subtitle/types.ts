/**
 * Subtitle engine, shared types.
 *
 * A Cue is one timed subtitle: [startMs, endMs) plus text where lines are
 * joined with "\n". Parsers never throw on partially-corrupt files; they
 * return what they could read plus per-cue errors, so one bad cue can't
 * sink a 900-cue episode.
 *
 * Provider-neutral, zero deps. Part of the svelka /subtitle pipeline (format core first;
 * asr/download/translate/mux land in later waves).
 */

export interface Cue {
	/** 1-based position in the file (re-numbered on serialize). */
	index: number;
	startMs: number;
	endMs: number;
	/** Plain text; multiple display lines joined with "\n". */
	text: string;
}

export interface ParseResult {
	cues: Cue[];
	/** Human-readable problems found while parsing (bad timestamps, overlaps…). */
	errors: string[];
}
