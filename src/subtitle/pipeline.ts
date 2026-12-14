/**
 * End-to-end subtitle job: URL (or local media file) → translated, synced,
 * styled subtitles (and optionally a video with them embedded).
 *
 *   probe → [original subs | whisper ASR] → dedupe → glossary → translate
 *         → condense → layout → audits → write .srt + .ass → [mux]
 *
 * Honesty contract: every quality compromise made along the way (skipped
 * cues, auto-captions instead of manual subs, lines that wouldn't fit,
 * glossary drift) lands in `warnings`, the caller shows them, nothing is
 * swallowed.
 *
 * Messages anglicized. svelka addition: `localMediaPath` runs a local audio/video file
 * straight through ASR with no network, so the whole pipeline is live-verifiable
 * offline (real whisper + injected completer + real ffmpeg). All process calls go
 * through injectable bins, so the orchestration is fully stub-testable.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { transcribe } from "./asr.ts";
import { type AssStyle, toAss } from "./ass.ts";
import {
	downloadAudio,
	downloadSubtitle,
	downloadVideo,
	pickSubtitleTrack,
	probeVideo,
} from "./download.ts";
import { burnIn, muxSoft } from "./mux.ts";
import { parseSubtitles, serializeSrt } from "./srt.ts";
import { applyLayout, auditBudget } from "./timing.ts";
import {
	type Completer,
	type Glossary,
	auditTermConsistency,
	buildGlossary,
	condenseCues,
	translateCues,
} from "./translate.ts";
import { type LocalMTRunner, translateCuesLocal } from "./localmt.ts";
import type { Cue } from "./types.ts";

/**
 * Collapse YouTube-style "rolling" auto-captions, where each cue repeats the
 * previous cue's last line and adds one new line. Translating those verbatim
 * would duplicate half the dialogue. Lines already shown in the previous cue
 * are dropped; cues left empty (pure repeats) just extend the previous cue's
 * display time.
 */
export function dedupeRollingCaptions(cues: Cue[]): Cue[] {
	const out: Cue[] = [];
	for (const c of cues) {
		let lines = c.text
			.split("\n")
			.map((l) => l.trim())
			.filter((l) => l.length > 0);
		const prev = out[out.length - 1];
		if (prev) {
			const prevLines = new Set(prev.text.split("\n").map((l) => l.trim()));
			while (lines.length > 0 && prevLines.has(lines[0]!)) lines = lines.slice(1);
		}
		const text = lines.join("\n").trim();
		if (!text || (prev && text === prev.text)) {
			if (prev && c.endMs > prev.endMs) prev.endMs = c.endMs;
			continue;
		}
		out.push({ ...c, text });
	}
	return out.map((c, i) => ({ ...c, index: i + 1 }));
}

export type EmbedMode = "soft" | "burn" | "none";
export type SourceKind = "manual" | "auto" | "asr";

export interface SubtitleJobOptions {
	/** Video URL (yt-dlp). Either this or localMediaPath is required. */
	url?: string;
	/** Local audio/video file → ASR directly, no network. Wins over url. */
	localMediaPath?: string;
	/** Human-readable target language for the LLM (e.g. "Turkish"). */
	targetLang: string;
	/** ISO-639-2 code for stream metadata (e.g. "tur"). */
	langCode: string;
	/** Everything (video, subs, temp files) lands here. Created if missing. */
	outDir: string;
	embed: EmbedMode;
	completer: Completer;
	/** Opt-in (--local): translate with the free local Opus-MT subprocess instead
	 * of the LLM 2-pass. Per-cue text only; glossary/condense are skipped and
	 * quality is below the LLM path. When set, completer is unused for translation. */
	localMT?: LocalMTRunner;
	style?: Partial<AssStyle>;
	asrModel?: string;
	onStatus?: (msg: string) => void;
	/** Test seams: stub binaries. */
	ytdlpBin?: string;
	whisperBin?: string;
	ffmpegBin?: string;
	timeoutMs?: number;
}

export interface SubtitleJobResult {
	srtPath: string;
	assPath: string;
	/** Present when embed !== "none". */
	videoPath?: string;
	/** The muxed/burned output, when embed !== "none". */
	outputPath?: string;
	sourceKind: SourceKind;
	cueCount: number;
	warnings: string[];
}

/** Run one video (or local file) through the whole pipeline. Throws classified errors. */
export async function runSubtitleJob(opts: SubtitleJobOptions): Promise<SubtitleJobResult> {
	if (!opts.url && !opts.localMediaPath)
		throw new Error("runSubtitleJob needs a url or a localMediaPath.");
	const warnings: string[] = [];
	const status = opts.onStatus ?? (() => {});
	await mkdir(opts.outDir, { recursive: true });
	const ytOpts = { bin: opts.ytdlpBin, timeoutMs: opts.timeoutMs, onStatus: status };

	let sourceCues: Cue[];
	let sourceKind: SourceKind;
	let title: string;
	let localVideoForEmbed: string | undefined;
	let metaLanguage: string | undefined;

	if (opts.localMediaPath) {
		// Local file → straight to ASR (no network).
		sourceKind = "asr";
		warnings.push("Local media file, transcribed with whisper; timings are approximate.");
		const parsed = await transcribe(opts.localMediaPath, {
			outDir: opts.outDir,
			bin: opts.whisperBin,
			model: opts.asrModel,
			timeoutMs: opts.timeoutMs,
			onStatus: status,
		});
		warnings.push(...parsed.errors.map((e) => `ASR: ${e}`));
		sourceCues = parsed.cues;
		title = path.basename(opts.localMediaPath).replace(/\.[^.]+$/, "");
		localVideoForEmbed = opts.localMediaPath;
	} else {
		// 1. What does the video offer?
		const meta = await probeVideo(opts.url!, ytOpts);
		metaLanguage = meta.language ?? undefined;
		title = meta.title ?? "video";
		const track = pickSubtitleTrack(meta);

		// 2. Original subs when they exist (perfect timings), ASR otherwise.
		if (track) {
			sourceKind = track.kind;
			if (track.kind === "auto")
				warnings.push("No original manual subtitles, used YouTube auto-captions; the source text may have errors.");
			const subPath = await downloadSubtitle(opts.url!, track, opts.outDir, ytOpts);
			const parsed = parseSubtitles(await readFile(subPath, "utf-8"));
			warnings.push(...parsed.errors.map((e) => `Source subtitle: ${e}`));
			if (parsed.cues.length === 0)
				throw new Error("The source subtitle file yielded no cues, it may be corrupt.");
			sourceCues = track.kind === "auto" ? dedupeRollingCaptions(parsed.cues) : parsed.cues;
		} else {
			sourceKind = "asr";
			warnings.push("The video has no subtitles, extracted from audio with whisper; timings are approximate.");
			const audioPath = await downloadAudio(opts.url!, opts.outDir, ytOpts);
			const parsed = await transcribe(audioPath, {
				outDir: opts.outDir,
				bin: opts.whisperBin,
				model: opts.asrModel,
				language: metaLanguage,
				timeoutMs: opts.timeoutMs,
				onStatus: status,
			});
			warnings.push(...parsed.errors.map((e) => `ASR: ${e}`));
			sourceCues = parsed.cues;
		}
	}

	// 3. Translate. Timings preserved by construction in both paths.
	let finalCues: Cue[];
	// Empty in local mode (no glossary built); the term audit then finds nothing,
	// which is honest since local MT enforces no glossary.
	let glossary: Glossary = { names: [], terms: {}, address: "", style: "" };
	if (opts.localMT) {
		// Opt-in local path: free Opus-MT, per-cue text only. No glossary/condense
		// (the model can't follow instructions), so consistency is best-effort.
		status("translating locally (Opus-MT)…");
		warnings.push(
			"Local MT (--local): free Opus-MT, per-cue translation; glossary, consistency and condense are skipped, so quality is below the LLM path.",
		);
		const lt = await translateCuesLocal(sourceCues, opts.localMT);
		warnings.push(...lt.warnings);
		finalCues = applyLayout(lt.cues);
	} else {
		// Default: LLM 2-pass with consistency machinery.
		const built = await buildGlossary(sourceCues, {
			targetLang: opts.targetLang,
			completer: opts.completer,
			onStatus: status,
		});
		glossary = built.glossary;
		warnings.push(...built.warnings);
		const translated = await translateCues(sourceCues, {
			targetLang: opts.targetLang,
			glossary,
			completer: opts.completer,
			onStatus: status,
		});
		warnings.push(...translated.warnings);
		const condensed = await condenseCues(translated.cues, opts.targetLang, opts.completer, status);
		warnings.push(...condensed.warnings);
		finalCues = applyLayout(condensed.cues);
	}

	// 4. Audits, report, never hide.
	const budget = auditBudget(finalCues);
	for (const c of budget.unlayoutable)
		warnings.push(`Line ${c.index} doesn't fit in 2 lines (check it manually).`);
	warnings.push(...auditTermConsistency(sourceCues, finalCues, glossary));

	// 5. Write subtitle artifacts.
	const baseName = title.replace(/[/\\:*?"<>|]/g, "_").slice(0, 80) || "video";
	const srtPath = path.join(opts.outDir, `${baseName}.${opts.langCode}.srt`);
	const assPath = path.join(opts.outDir, `${baseName}.${opts.langCode}.ass`);
	await writeFile(srtPath, serializeSrt(finalCues), "utf-8");
	await writeFile(assPath, toAss(finalCues, opts.style), "utf-8");

	// 6. Optional embed.
	let videoPath: string | undefined;
	let outputPath: string | undefined;
	if (opts.embed !== "none") {
		videoPath = localVideoForEmbed ?? (await downloadVideo(opts.url!, opts.outDir, ytOpts));
		const ffOpts = { bin: opts.ffmpegBin, timeoutMs: opts.timeoutMs, onStatus: status };
		outputPath =
			opts.embed === "burn"
				? await burnIn(videoPath, assPath, opts.langCode, ffOpts)
				: await muxSoft(videoPath, srtPath, opts.langCode, ffOpts);
	}

	return {
		srtPath,
		assPath,
		videoPath,
		outputPath,
		sourceKind,
		cueCount: finalCues.length,
		warnings,
	};
}
