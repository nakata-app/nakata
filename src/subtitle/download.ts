/**
 * yt-dlp wrapper for the subtitle pipeline.
 *
 * Strategy: probe video metadata first (`yt-dlp -J`). If the video ships
 * subtitles, download the best track (manual beats auto-captions, the
 * video's own language beats others), original subs carry perfect cue
 * timings, which ASR can only approximate. Audio download is the whisper
 * fallback when no usable track exists.
 *
 * Everything decision-shaped is a pure function so tests never need the
 * network; process calls go through one small runner that tests replace
 * with a stub binary.
 *
 * Messages anglicized. The live network calls (probe/download) are gated on approval at
 * the command layer; the pure decisions + the stub-driven IO are fully tested.
 */

import { readdir } from "node:fs/promises";
import path from "node:path";
import { type RunOptions, type RunResult, runProcess } from "./proc.ts";

export type { RunOptions, RunResult } from "./proc.ts";

/** Subset of `yt-dlp -J` output the pipeline cares about. */
export interface VideoMeta {
	id?: string;
	title?: string;
	/** Original spoken language, when yt-dlp knows it (e.g. "en"). */
	language?: string | null;
	duration?: number;
	subtitles?: Record<string, { ext?: string }[]>;
	automatic_captions?: Record<string, { ext?: string }[]>;
}

export interface SubtitleTrack {
	lang: string;
	kind: "manual" | "auto";
}

/**
 * Pick the best available subtitle track. Preference order:
 *   1. manual track in the video's own language
 *   2. any manual track (first preferred lang that exists, else first listed)
 *   3. auto-captions in the video's own language
 *   4. null, caller falls back to ASR (whisper)
 * Auto-captions in a language the video isn't spoken in are machine
 * translations of machine transcripts, worse than our own ASR, so they
 * never win over the original-language auto track.
 */
export function pickSubtitleTrack(
	meta: VideoMeta,
	preferredLangs: string[] = [],
): SubtitleTrack | null {
	const manual = Object.keys(meta.subtitles ?? {});
	const auto = Object.keys(meta.automatic_captions ?? {});
	const orig = meta.language ?? undefined;

	const matchLang = (langs: string[], want: string | undefined) =>
		want ? langs.find((l) => l === want || l.startsWith(`${want}-`)) : undefined;

	const manualOrig = matchLang(manual, orig);
	if (manualOrig) return { lang: manualOrig, kind: "manual" };
	for (const p of preferredLangs) {
		const hit = matchLang(manual, p);
		if (hit) return { lang: hit, kind: "manual" };
	}
	if (manual.length > 0) return { lang: manual[0]!, kind: "manual" };

	const autoOrig = matchLang(auto, orig);
	if (autoOrig) return { lang: autoOrig, kind: "auto" };
	return null;
}

/** Map raw yt-dlp failure output to one actionable message. */
export function classifyYtDlpError(stderr: string, code: number | null): string {
	if (/\[timeout\]/.test(stderr))
		return "yt-dlp exceeded the time limit, the connection may be slow or the video very large.";
	const s = stderr.toLowerCase();
	if (/private video|sign in to confirm|login required|members-only/.test(s))
		return "The video is private or requires sign-in, I can't download this link.";
	if (/video unavailable|404|has been removed|account .* terminated/.test(s))
		return "Video not found (removed or wrong link).";
	if (/not available in your country|geo restrict/.test(s))
		return "The video is geo-restricted (not accessible from this country).";
	if (/http error 403|access denied/.test(s))
		return "Access denied (403), YouTube may have changed; try updating with `yt-dlp -U`.";
	if (/unsupported url/.test(s))
		return "yt-dlp doesn't recognize this site, give a supported video link.";
	if (/network|timed? out|connection|getaddrinfo|temporary failure/.test(s))
		return "Network error, check the connection and try again.";
	if (/no such file|command not found|enoent/.test(s))
		return "yt-dlp not found, install it with `pip3 install yt-dlp` or `brew install yt-dlp`.";
	const tail = stderr.trim().split("\n").slice(-2).join(" ").slice(0, 200);
	return `yt-dlp failed (exit code ${code ?? "?"}). It may be outdated: \`yt-dlp -U\`. Detail: ${tail}`;
}

/** Run yt-dlp once. Never throws on non-zero exit, callers classify. */
export function runYtDlp(args: string[], opts: RunOptions = {}): Promise<RunResult> {
	return runProcess(opts.bin ?? "yt-dlp", args, opts);
}

/** Probe metadata without downloading anything (`yt-dlp -J --no-playlist`). */
export async function probeVideo(url: string, opts: RunOptions = {}): Promise<VideoMeta> {
	opts.onStatus?.("Fetching video info…");
	const r = await runYtDlp(["-J", "--no-playlist", url], opts);
	if (r.code !== 0) throw new Error(classifyYtDlpError(r.stderr, r.code));
	try {
		return JSON.parse(r.stdout) as VideoMeta;
	} catch {
		throw new Error("yt-dlp returned invalid metadata (could not parse JSON).");
	}
}

/**
 * Download one subtitle track as .srt into outDir. Returns the file path.
 * yt-dlp names files itself, so we diff the directory listing instead of
 * guessing the template-expanded name.
 */
export async function downloadSubtitle(
	url: string,
	track: SubtitleTrack,
	outDir: string,
	opts: RunOptions = {},
): Promise<string> {
	opts.onStatus?.(`Downloading subtitles (${track.lang}, ${track.kind})…`);
	const before = new Set(await readdir(outDir));
	const flag = track.kind === "manual" ? "--write-subs" : "--write-auto-subs";
	const r = await runYtDlp(
		[
			"--skip-download",
			flag,
			"--sub-langs",
			track.lang,
			"--convert-subs",
			"srt",
			"--no-playlist",
			"-o",
			path.join(outDir, "%(title).80s.%(ext)s"),
			url,
		],
		opts,
	);
	if (r.code !== 0) throw new Error(classifyYtDlpError(r.stderr, r.code));
	const after = await readdir(outDir);
	const created = after.filter((f) => !before.has(f) && /\.(srt|vtt)$/i.test(f));
	if (created.length === 0)
		throw new Error(
			`yt-dlp produced no subtitle file (${track.lang}/${track.kind}), the track was listed but didn't download. ` +
				`New files in dir: [${after.filter((f) => !before.has(f)).join(", ") || "none"}]. ` +
				`yt-dlp stderr (last 300): ${r.stderr.slice(-300).trim() || "empty"}`,
		);
	// Prefer .srt if both appeared.
	created.sort((a, b) => Number(b.endsWith(".srt")) - Number(a.endsWith(".srt")));
	return path.join(outDir, created[0]!);
}

/** Download best audio as m4a/webm for the whisper ASR fallback. */
export async function downloadAudio(url: string, outDir: string, opts: RunOptions = {}): Promise<string> {
	opts.onStatus?.("Downloading audio (for ASR)…");
	const before = new Set(await readdir(outDir));
	const r = await runYtDlp(
		["-f", "bestaudio", "--no-playlist", "-o", path.join(outDir, "%(title).80s.%(ext)s"), url],
		opts,
	);
	if (r.code !== 0) throw new Error(classifyYtDlpError(r.stderr, r.code));
	const after = await readdir(outDir);
	const created = after.filter((f) => !before.has(f));
	if (created.length === 0) throw new Error("yt-dlp produced no audio file.");
	return path.join(outDir, created[0]!);
}

/** Download the full video (subtitles get muxed into this later). */
export async function downloadVideo(url: string, outDir: string, opts: RunOptions = {}): Promise<string> {
	opts.onStatus?.("Downloading video…");
	const before = new Set(await readdir(outDir));
	const r = await runYtDlp(
		[
			"-f",
			"bv*+ba/b",
			"--merge-output-format",
			"mp4",
			"--no-playlist",
			"-o",
			path.join(outDir, "%(title).80s.%(ext)s"),
			url,
		],
		opts,
	);
	if (r.code !== 0) throw new Error(classifyYtDlpError(r.stderr, r.code));
	const after = await readdir(outDir);
	const created = after.filter((f) => !before.has(f) && /\.(mp4|mkv|webm|mov)$/i.test(f));
	if (created.length === 0) throw new Error("yt-dlp produced no video file.");
	return path.join(outDir, created[0]!);
}
