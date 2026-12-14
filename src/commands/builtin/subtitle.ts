// /subtitle, generate translated, synced subtitles for a video URL or a local
// media file. A LOCAL command: it runs the subtitle pipeline (yt-dlp/whisper/LLM/
// ffmpeg) directly and returns a summary, never reaching the agent loop.
//
// The argument grammar is pure and unit-tested; the live pipeline run happens only
// when the user actually invokes the command (their explicit go-ahead to fetch the
// video and spend translation tokens). Parity: src/commands/subtitle/args.ts,
// extended here to also accept LOCAL media paths (svelka's pipeline localMediaPath).

import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { LocalCommand } from "../types.ts";
import type { EmbedMode } from "../../subtitle/pipeline.ts";
import { runSubtitleJob } from "../../subtitle/pipeline.ts";
import { providerCompleter } from "../../subtitle/translate.ts";
import { makePythonRunner } from "../../subtitle/localmt.ts";

// Bundled local-MT script, resolved relative to this module so it is found
// regardless of the user's cwd. Opus-MT default is EN->TR.
const MT_SCRIPT = fileURLToPath(
	new URL("../../../scripts/mt_translate.py", import.meta.url),
);

/**
 * LLM for the subtitle translation pass. Translation quality is bounded by the
 * model, and flash-tier reasoning models visibly degrade on Turkish (garbled
 * words, invented tokens); Gemini Flash 3.7 is the tuned standard (verified
 * live on an EN->TR run 2026-09-06). Env override for experiments.
 */
export const SUBTITLE_MODEL = process.env.SVELKA_SUBTITLE_MODEL?.trim() || "gemini-3.7-flash";

export interface LangSpec {
	/** English name the LLM prompt uses ("Turkish"). */
	targetLang: string;
	/** ISO-639-2 code for stream metadata ("tur"). */
	langCode: string;
}

const LANGS: Record<string, LangSpec> = {
	tr: { targetLang: "Turkish", langCode: "tur" },
	turkce: { targetLang: "Turkish", langCode: "tur" },
	türkçe: { targetLang: "Turkish", langCode: "tur" },
	turkish: { targetLang: "Turkish", langCode: "tur" },
	en: { targetLang: "English", langCode: "eng" },
	ingilizce: { targetLang: "English", langCode: "eng" },
	english: { targetLang: "English", langCode: "eng" },
	de: { targetLang: "German", langCode: "ger" },
	almanca: { targetLang: "German", langCode: "ger" },
	german: { targetLang: "German", langCode: "ger" },
	fr: { targetLang: "French", langCode: "fre" },
	fransizca: { targetLang: "French", langCode: "fre" },
	french: { targetLang: "French", langCode: "fre" },
	es: { targetLang: "Spanish", langCode: "spa" },
	ispanyolca: { targetLang: "Spanish", langCode: "spa" },
	spanish: { targetLang: "Spanish", langCode: "spa" },
	it: { targetLang: "Italian", langCode: "ita" },
	italyanca: { targetLang: "Italian", langCode: "ita" },
	italian: { targetLang: "Italian", langCode: "ita" },
	ru: { targetLang: "Russian", langCode: "rus" },
	rusca: { targetLang: "Russian", langCode: "rus" },
	russian: { targetLang: "Russian", langCode: "rus" },
	ja: { targetLang: "Japanese", langCode: "jpn" },
	japonca: { targetLang: "Japanese", langCode: "jpn" },
	japanese: { targetLang: "Japanese", langCode: "jpn" },
	ar: { targetLang: "Arabic", langCode: "ara" },
	arapca: { targetLang: "Arabic", langCode: "ara" },
	arabic: { targetLang: "Arabic", langCode: "ara" },
};

const EMBEDS: Record<string, EmbedMode> = {
	soft: "soft",
	gom: "soft",
	burn: "burn",
	yak: "burn",
	none: "none",
	yok: "none",
	sade: "none",
};

/** A media file we can transcribe locally (no download). */
const MEDIA_EXT = /\.(mp4|mkv|webm|mov|avi|wav|mp3|m4a|aac|flac|ogg|oga|opus|aiff?)$/i;

export const USAGE =
	"Usage: /subtitle <video-url-or-file…> [lang] [soft|burn|none] [--local]\n" +
	"  lang: tr (default), en, de, fr, es, it, ru, ja, ar, language names also work\n" +
	"  soft = embedded but toggleable (default) · burn = burned into the picture · none = subtitle files only\n" +
	"  --local = free offline Opus-MT (EN to TR) instead of the LLM; lower quality, no glossary, no token cost";

export function resolveLanguage(token: string): LangSpec | null {
	return LANGS[token.toLowerCase()] ?? null;
}

export interface SubtitleSource {
	kind: "url" | "local";
	value: string;
}

export interface ParsedSubtitleArgs {
	sources: SubtitleSource[];
	lang: LangSpec;
	embed: EmbedMode;
	/** --local: use the offline Opus-MT subprocess instead of the LLM. */
	local: boolean;
}

export type ParseOutcome =
	| { ok: true; value: ParsedSubtitleArgs }
	| { ok: false; error: string };

/** True if a token looks like a local media path (not a url/lang/embed). */
function looksLikeLocalPath(t: string): boolean {
	return /[/\\~]/.test(t) || t.startsWith(".") || MEDIA_EXT.test(t);
}

/** Parse "/subtitle <url|file…> [lang] [embed]". Order-free. Pure. */
export function parseSubtitleArgs(raw: string): ParseOutcome {
	const tokens = raw.trim().split(/\s+/).filter(Boolean);
	const sources: SubtitleSource[] = [];
	let lang: LangSpec | null = null;
	let embed: EmbedMode | null = null;
	let local = false;

	for (const t of tokens) {
		if (t === "--local" || t.toLowerCase() === "yerel") {
			local = true;
			continue;
		}
		if (/^https?:\/\//i.test(t)) {
			sources.push({ kind: "url", value: t });
			continue;
		}
		const e = EMBEDS[t.toLowerCase()];
		if (e) {
			if (embed) return { ok: false, error: `More than one embed mode given ("${t}").\n${USAGE}` };
			embed = e;
			continue;
		}
		const l = resolveLanguage(t);
		if (l) {
			if (lang) return { ok: false, error: `More than one language given ("${t}").\n${USAGE}` };
			lang = l;
			continue;
		}
		// A path-like token is a local media source; anything else is an error
		// (silently guessing what the user meant is how the wrong file gets used).
		if (looksLikeLocalPath(t)) {
			sources.push({ kind: "local", value: t });
			continue;
		}
		return { ok: false, error: `Unrecognized argument: "${t}".\n${USAGE}` };
	}

	if (sources.length === 0) return { ok: false, error: `A video URL or local file is required.\n${USAGE}` };

	return {
		ok: true,
		value: { sources, lang: lang ?? LANGS.tr!, embed: embed ?? "soft", local },
	};
}

export const subtitleCommand: LocalCommand = {
	type: "local",
	name: "subtitle",
	description:
		"Generate translated, synced subtitles for a video URL or local media file (whisper ASR + LLM translation, optional embed).",
	async execute(input, ctx) {
		const parsed = parseSubtitleArgs(input.args.join(" "));
		if (!parsed.ok) return { content: parsed.error, isError: true };
		const { sources, lang, embed, local } = parsed.value;
		const outDir = join(ctx.cwd, "svelka_subtitles");
		// Subtitle translation runs on the tuned model, not the session model:
		// the session default (a reasoning model) produced visibly bad Turkish.
		const completer = providerCompleter(SUBTITLE_MODEL);
		// --local routes translation through the bundled Opus-MT subprocess (EN->TR).
		const localMT = local ? makePythonRunner({ scriptPath: MT_SCRIPT }) : undefined;
		const blocks: string[] = [];
		for (const src of sources) {
			try {
				const r = await runSubtitleJob({
					url: src.kind === "url" ? src.value : undefined,
					localMediaPath: src.kind === "local" ? src.value : undefined,
					targetLang: lang.targetLang,
					langCode: lang.langCode,
					outDir,
					embed,
					completer,
					localMT,
				});
				const warn = r.warnings.length ? `\n  warnings:\n${r.warnings.map((w) => `   - ${w}`).join("\n")}` : "";
				blocks.push(
					`✓ ${src.value} → ${r.cueCount} cues (${r.sourceKind} → ${lang.targetLang})\n  srt: ${r.srtPath}\n  ass: ${r.assPath}${r.outputPath ? `\n  video: ${r.outputPath}` : ""}${warn}`,
				);
			} catch (e) {
				blocks.push(`✗ ${src.value}, ${e instanceof Error ? e.message : String(e)}`);
			}
		}
		return { content: blocks.join("\n\n") };
	},
};
