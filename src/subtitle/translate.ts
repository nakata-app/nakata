/**
 * Consistency-first subtitle translation.
 *
 * Two-pass design, like a real localization workflow:
 *   1. buildGlossary, scan the dialogue once and FIX the decisions that must
 *      not drift: character/proper names (never translated), recurring terms
 *      (one canonical translation), and the address form (sen/siz, tu/vous…).
 *   2. translateCues, translate in chunks; every chunk carries the glossary
 *      and the last few already-translated lines (rolling context) so tone
 *      stays continuous across a whole episode.
 *
 * Cue TIMINGS are never touched: translation replaces text only, so sync is
 * preserved by construction. Each line is sent with its character budget
 * (from timing.maxCharsFor) and over-budget output goes through a condense
 * pass; what still doesn't fit is reported, never silently shipped.
 *
 * The LLM is injected as a `Completer` so every failure mode (wrong line
 * count, empty output, garbage JSON) is unit-testable without a network.
 *
 * User-facing strings anglicized, provider wiring adapted to svelka's provider layer.
 * Only providerCompleter() touches the network, everything else runs against an
 * injected Completer (tested with a fake, no LLM call / no money).
 */

import { createProvider, resolveProviderConfig } from "../provider/index.ts";
import { maxCharsFor } from "./timing.ts";
import type { Cue } from "./types.ts";

/** Minimal LLM surface this module needs. Production: providerCompleter(). */
export type Completer = (
	systemPrompt: string,
	userText: string,
) => Promise<string>;

/** Production completer on top of svelka's provider layer. */
export function providerCompleter(model?: string): Completer {
	const config = resolveProviderConfig(model);
	const provider = createProvider(config);
	return (systemPrompt, userText) =>
		provider.completeSync({
			model: config.model,
			systemPrompt,
			messages: [{ type: "user", content: userText }],
			tools: [],
			maxTokens: config.maxTokens ?? 32_000,
		});
}

// ── Glossary pass ────────────────────────────────────────

export interface Glossary {
	/** Proper names to keep verbatim (characters, places, brands). */
	names: string[];
	/** Recurring term → its one canonical translation. */
	terms: Record<string, string>;
	/** Address form for the target language (e.g. "sen" | "siz"). */
	address: string;
	/** Free-form tone notes ("slang allowed", "period-accurate language"…). */
	style: string;
}

export const EMPTY_GLOSSARY: Glossary = {
	names: [],
	terms: {},
	address: "",
	style: "",
};

/** Strip ```fences``` and parse the glossary JSON defensively. Null on garbage. */
export function parseGlossaryResponse(raw: string): Glossary | null {
	const stripped = raw
		.trim()
		.replace(/^```(?:json)?\s*/i, "")
		.replace(/```\s*$/, "");
	const start = stripped.indexOf("{");
	const end = stripped.lastIndexOf("}");
	if (start === -1 || end <= start) return null;
	try {
		const j = JSON.parse(stripped.slice(start, end + 1)) as Record<string, unknown>;
		return {
			names: Array.isArray(j.names) ? j.names.map(String) : [],
			terms:
				j.terms && typeof j.terms === "object" && !Array.isArray(j.terms)
					? Object.fromEntries(
							Object.entries(j.terms as object).map(([k, v]) => [k, String(v)]),
						)
					: {},
			address: typeof j.address === "string" ? j.address : "",
			style: typeof j.style === "string" ? j.style : "",
		};
	} catch {
		return null;
	}
}

/** Spread-sample up to `cap` cues across the whole runtime (start AND end matter). */
export function sampleCues(cues: Cue[], cap = 200): Cue[] {
	if (cues.length <= cap) return cues;
	const step = cues.length / cap;
	const out: Cue[] = [];
	for (let i = 0; i < cap; i++) out.push(cues[Math.floor(i * step)]!);
	return out;
}

export interface GlossaryOptions {
	targetLang: string;
	completer: Completer;
	onStatus?: (msg: string) => void;
}

const GLOSSARY_SYSTEM = (targetLang: string) =>
	`You are the lead localizer preparing a TV-series translation bible for ${targetLang}. From the dialogue sample, extract ONLY JSON (no prose, no markdown fence) with keys: "names" (array: PROPER NOUNS ONLY, character, place or brand names that must stay untranslated; never common nouns like "elephants" or "the lab"), "terms" (object: recurring source term -> the ONE ${targetLang} translation to use everywhere), "address" (the formality decision for ${targetLang} pronouns/conjugation, e.g. "sen" or "siz" for Turkish, pick ONE based on the relationships you see), "style" (one short sentence of tone guidance). Output: a single JSON object.`;

/**
 * Build the translation bible. One retry on unparseable output; after that
 * returns EMPTY_GLOSSARY plus a warning, translation can proceed, just with
 * weaker consistency guarantees (caller decides whether that's acceptable).
 */
export async function buildGlossary(
	cues: Cue[],
	opts: GlossaryOptions,
): Promise<{ glossary: Glossary; warnings: string[] }> {
	opts.onStatus?.("Extracting the series glossary…");
	const sample = sampleCues(cues)
		.map((c) => c.text.replace(/\n/g, " "))
		.join("\n");
	const system = GLOSSARY_SYSTEM(opts.targetLang);
	for (let attempt = 0; attempt < 2; attempt++) {
		const raw = await opts.completer(
			attempt === 0
				? system
				: `${system} IMPORTANT: previous answer was not valid JSON. Output raw JSON only.`,
			sample,
		);
		const g = parseGlossaryResponse(raw);
		if (g) return { glossary: g, warnings: [] };
	}
	return {
		glossary: EMPTY_GLOSSARY,
		warnings: [
			"Could not build a glossary (the model returned invalid JSON twice), translating without one; consistency guarantees are weaker.",
		],
	};
}

// ── Translation pass ─────────────────────────────────────

/**
 * Models sometimes echo the [≤N] budget marker back in front of the
 * translation (observed live with deepseek-chat). It is never part of the
 * subtitle text, so strip it defensively instead of trusting the prompt.
 */
const BUDGET_ECHO = /^\[\s*(?:≤|<=?)\s*\d+\s*\]\s*/;

/** Parse "1) text" / "2. text" / "3: text" numbered output. Null unless EXACTLY `expected` lines. */
export function parseNumberedLines(raw: string, expected: number): string[] | null {
	const out = new Map<number, string>();
	for (const line of raw.split("\n")) {
		const m = line.match(/^\s*(\d+)\s*[).:\-]\s*(.*\S)\s*$/);
		if (!m) continue;
		const text = m[2]!.replace(BUDGET_ECHO, "").trim();
		if (text) out.set(Number.parseInt(m[1]!, 10), text);
	}
	if (out.size !== expected) return null;
	const arr: string[] = [];
	for (let i = 1; i <= expected; i++) {
		const v = out.get(i);
		if (v === undefined) return null;
		arr.push(v);
	}
	return arr;
}

export interface TranslateOptions {
	targetLang: string;
	glossary: Glossary;
	completer: Completer;
	/** Cues per LLM request. Smaller = more context discipline, more calls. */
	chunkSize?: number;
	/** Rolling-context lines carried between chunks. */
	contextLines?: number;
	onStatus?: (msg: string) => void;
}

function glossaryBlock(g: Glossary): string {
	const parts: string[] = [];
	if (g.names.length) parts.push(`Do NOT translate these names: ${g.names.join(", ")}.`);
	const terms = Object.entries(g.terms);
	if (terms.length)
		parts.push(
			`Fixed term translations (use EXACTLY these every time): ${terms.map(([s, t]) => `"${s}" -> "${t}"`).join("; ")}.`,
		);
	if (g.address) parts.push(`Address form: use "${g.address}" consistently.`);
	if (g.style) parts.push(`Tone: ${g.style}`);
	return parts.join("\n");
}

const TRANSLATE_SYSTEM = (targetLang: string, g: Glossary) =>
	`You are a professional film/TV subtitle translator translating into ${targetLang}. Translate each numbered subtitle line. Rules:\n- Return the SAME numbered lines, one per input line. Never merge, split, skip, or add lines.\n- Each line shows its character budget as [≤N]. Stay within it: subtitles must be readable in the time they're on screen. Condense naturally (drop fillers, not meaning). NEVER repeat the [≤N] marker in your output, return only the translated text.\n- Translate meaning and register, not words. Keep names as given. No translator notes, no quotes, no commentary.\n${glossaryBlock(g)}`;

/**
 * Translate all cues, preserving timings. Chunked with rolling context.
 * A chunk whose response has the wrong line count gets ONE retry with a
 * sterner instruction; a second failure throws (loud beats silently wrong).
 */
export async function translateCues(
	cues: Cue[],
	opts: TranslateOptions,
): Promise<{ cues: Cue[]; warnings: string[] }> {
	const chunkSize = opts.chunkSize ?? 40;
	const contextLines = opts.contextLines ?? 3;
	const system = TRANSLATE_SYSTEM(opts.targetLang, opts.glossary);
	const out: Cue[] = [];
	const warnings: string[] = [];

	for (let start = 0; start < cues.length; start += chunkSize) {
		const chunk = cues.slice(start, start + chunkSize);
		opts.onStatus?.(`Translating… ${Math.min(start + chunk.length, cues.length)}/${cues.length}`);
		const numbered = chunk
			.map((c, i) => {
				const budget = maxCharsFor(c.endMs - c.startMs);
				return `${i + 1}) [≤${budget}] ${c.text.replace(/\n/g, " ")}`;
			})
			.join("\n");
		const context =
			out.length > 0
				? `Previous lines already translated (continue seamlessly):\n${out
						.slice(-contextLines)
						.map((c) => c.text.replace(/\n/g, " "))
						.join("\n")}\n\n`
				: "";
		let lines: string[] | null = null;
		for (let attempt = 0; attempt < 2 && !lines; attempt++) {
			const raw = await opts.completer(
				attempt === 0
					? system
					: `${system}\nIMPORTANT: your previous answer had the wrong number of lines. Return EXACTLY ${chunk.length} numbered lines.`,
				`${context}Translate lines 1-${chunk.length}:\n${numbered}`,
			);
			lines = parseNumberedLines(raw, chunk.length);
		}
		if (!lines) {
			throw new Error(
				`Translation block ${start + 1}-${start + chunk.length} returned the wrong line count twice, stopping (better than shipping misaligned subtitles).`,
			);
		}
		for (let i = 0; i < chunk.length; i++) {
			out.push({ ...chunk[i]!, text: lines[i]! });
		}
	}
	return { cues: out, warnings };
}

// ── Condense pass ────────────────────────────────────────

const CONDENSE_SYSTEM = (targetLang: string) =>
	`You shorten ${targetLang} subtitle lines that exceed their on-screen character budget. Return the SAME numbered lines, shortened to fit [≤N]. Preserve meaning and tone; cut fillers, redundancy and hedges first. Never drop names or negations. No commentary, and NEVER repeat the [≤N] marker in your output.`;

/**
 * Shorten over-budget cues. One batched attempt + one retry for survivors;
 * cues still over budget keep the SHORTEST version seen and get a warning ,
 * a slightly fast subtitle beats a missing or mistranslated one.
 */
export async function condenseCues(
	cues: Cue[],
	targetLang: string,
	completer: Completer,
	onStatus?: (msg: string) => void,
): Promise<{ cues: Cue[]; warnings: string[] }> {
	const warnings: string[] = [];
	const result = [...cues];
	let pending = result.flatMap((c, i) =>
		c.text.replace(/\n/g, " ").trim().length > maxCharsFor(c.endMs - c.startMs)
			? [{ i, c }]
			: [],
	);

	for (let attempt = 0; attempt < 2 && pending.length > 0; attempt++) {
		onStatus?.(`Condensing ${pending.length} over-budget line(s)…`);
		const numbered = pending
			.map(
				({ c }, k) =>
					`${k + 1}) [≤${maxCharsFor(c.endMs - c.startMs)}] ${c.text.replace(/\n/g, " ")}`,
			)
			.join("\n");
		const raw = await completer(CONDENSE_SYSTEM(targetLang), numbered);
		const lines = parseNumberedLines(raw, pending.length);
		if (!lines) continue; // wrong shape → retry loop handles it
		const stillOver: typeof pending = [];
		for (let k = 0; k < pending.length; k++) {
			const { i, c } = pending[k]!;
			const candidate = lines[k]!;
			const budget = maxCharsFor(c.endMs - c.startMs);
			// Keep the shortest version seen so a bad attempt can't make things worse.
			if (candidate.trim().length < result[i]!.text.replace(/\n/g, " ").trim().length) {
				result[i] = { ...result[i]!, text: candidate.trim() };
			}
			if (result[i]!.text.length > budget) stillOver.push({ i, c: result[i]! });
		}
		pending = stillOver;
	}
	for (const { i } of pending) {
		warnings.push(
			`Line ${i + 1} couldn't be fit to its budget (${result[i]!.text.length} chars), kept the shortest version; may read slightly fast.`,
		);
	}
	return { cues: result, warnings };
}

// ── Consistency audit (pure) ─────────────────────────────

/**
 * Verify the glossary was actually obeyed: every source cue that contains a
 * glossary term must have that term's fixed translation in its output cue.
 * Pure string check, cheap, runs on the whole episode, catches drift the
 * rolling context failed to prevent.
 */
export function auditTermConsistency(
	source: Cue[],
	translated: Cue[],
	glossary: Glossary,
): string[] {
	const violations: string[] = [];
	const n = Math.min(source.length, translated.length);
	if (source.length !== translated.length) {
		violations.push(
			`Cue count mismatch: source ${source.length}, translation ${translated.length}, alignment is broken.`,
		);
	}
	for (const [term, fixed] of Object.entries(glossary.terms)) {
		const t = term.toLowerCase();
		const f = fixed.toLowerCase();
		for (let i = 0; i < n; i++) {
			if (source[i]!.text.toLowerCase().includes(t) && !translated[i]!.text.toLowerCase().includes(f)) {
				violations.push(
					`Term drift: cue ${i + 1} has "${term}" in the source but "${fixed}" is missing in the translation.`,
				);
			}
		}
	}
	for (const name of glossary.names) {
		const nm = name.toLowerCase();
		for (let i = 0; i < n; i++) {
			if (source[i]!.text.toLowerCase().includes(nm) && !translated[i]!.text.toLowerCase().includes(nm)) {
				violations.push(
					`Name dropped: cue ${i + 1} has "${name}" in the source but not in the translation.`,
				);
			}
		}
	}
	return violations;
}