/**
 * ffmpeg embedding for translated subtitles.
 *
 * Two modes:
 *   - SOFT (default): the subtitle goes in as its own stream, toggleable in
 *     the player, lossless, instant (`-c copy`). mp4 gets mov_text, mkv gets
 *     srt (containers only accept certain subtitle codecs).
 *   - BURN: pixels rewritten with the text. Needs ffmpeg's `subtitles`
 *     filter (libass), which not every ffmpeg build ships, so burn-in is
 *     capability-checked at runtime and fails with an honest, actionable error
 *     instead of a fake success. Font styling is still available via the .ass
 *     output (ass.ts).
 *
 * Messages anglicized. classifyFfmpegError checks the explicit [timeout] marker first
 * (consistency with asr.ts, the proc timeout message ends in "killed").
 */

import { stat } from "node:fs/promises";
import path from "node:path";
import { type RunOptions, runProcess } from "./proc.ts";

/** Parse `ffmpeg -filters` output: is the libass `subtitles` filter present? */
export function hasSubtitlesFilter(filtersOutput: string): boolean {
	return /^\s*[A-Z.|]*\s+subtitles\s+/m.test(filtersOutput);
}

/** Map raw ffmpeg failure output to one actionable message. */
export function classifyFfmpegError(
	stderr: string,
	code: number | null,
): string {
	if (/\[timeout\]/.test(stderr))
		return "ffmpeg exceeded the time limit, the file may be very large.";
	const s = stderr.toLowerCase();
	if (/no such file|command not found|enoent/.test(s))
		return "ffmpeg not found, install it with `brew install ffmpeg`.";
	if (/invalid data found|moov atom not found/.test(s))
		return "The video file is corrupt or unrecognized, try downloading it again.";
	if (/codec .* not currently supported in .* container|could not find tag/.test(s))
		return "This subtitle codec can't go into that container, try an .mkv output.";
	if (/no space left/.test(s)) return "Disk is full, free up space and retry.";
	if (/permission denied/.test(s))
		return "No write permission, check the output directory.";
	const tail = stderr.trim().split("\n").slice(-2).join(" ").slice(0, 200);
	return `ffmpeg failed (exit code ${code ?? "?"}). Detail: ${tail}`;
}

/** Container-appropriate subtitle codec. */
export function subCodecFor(outputExt: string): string {
	const e = outputExt.toLowerCase().replace(/^\./, "");
	if (e === "mp4" || e === "mov" || e === "m4v") return "mov_text";
	return "srt"; // mkv (and our fallback container) accept srt
}

/**
 * Output path next to the input: "<name>.<lang>.subbed.<ext>". mp4/mov keep
 * their container; everything else (webm, avi…) goes to mkv, it accepts
 * srt streams unconditionally, so the copy can't fail on codec/container
 * mismatch.
 */
export function outputPathFor(videoPath: string, lang: string): string {
	const ext = path.extname(videoPath).toLowerCase();
	const keep = ext === ".mp4" || ext === ".mov" || ext === ".m4v";
	const outExt = keep ? ext : ".mkv";
	const base = videoPath.slice(0, videoPath.length - ext.length);
	return `${base}.${lang}.subbed${outExt}`;
}

/** Probe this machine's ffmpeg for burn-in (libass) support. */
export async function probeBurnSupport(opts: RunOptions = {}): Promise<boolean> {
	const r = await runProcess(opts.bin ?? "ffmpeg", ["-hide_banner", "-filters"], {
		timeoutMs: opts.timeoutMs ?? 15_000,
	});
	if (r.code !== 0) return false;
	return hasSubtitlesFilter(r.stdout);
}

/**
 * Soft-mux: add the subtitle as a stream, no re-encode. Verifies the output
 * actually exists and is non-empty, "ffmpeg exited 0" alone is not done.
 */
export async function muxSoft(
	videoPath: string,
	subtitlePath: string,
	lang: string,
	opts: RunOptions = {},
): Promise<string> {
	opts.onStatus?.("Embedding subtitles into the video…");
	const outPath = outputPathFor(videoPath, lang);
	const codec = subCodecFor(path.extname(outPath));
	const r = await runProcess(
		opts.bin ?? "ffmpeg",
		[
			"-y",
			"-hide_banner",
			"-i",
			videoPath,
			"-i",
			subtitlePath,
			"-map",
			"0",
			"-map",
			"1:0",
			"-c",
			"copy",
			"-c:s",
			codec,
			"-metadata:s:s:0",
			`language=${lang}`,
			outPath,
		],
		opts,
	);
	if (r.code !== 0) throw new Error(classifyFfmpegError(r.stderr, r.code));
	let size = 0;
	try {
		size = (await stat(outPath)).size;
	} catch {
		size = 0;
	}
	if (size === 0)
		throw new Error("ffmpeg produced no output file (silent failure), muxing failed.");
	return outPath;
}

/**
 * Burn-in: rewrite pixels with the subtitles (font guaranteed everywhere,
 * but re-encodes video). Capability-checked: refuses honestly when this
 * ffmpeg lacks libass instead of pretending.
 */
export async function burnIn(
	videoPath: string,
	subtitlePath: string,
	lang: string,
	opts: RunOptions = {},
): Promise<string> {
	const supported = await probeBurnSupport(opts);
	if (!supported) {
		throw new Error(
			"This ffmpeg build does not support burn-in, the `subtitles` filter (libass) is missing. " +
				"Options: 1) use soft mux (toggleable in the player), 2) place the .ass file next to the video with the same base name, " +
				"3) install an ffmpeg built with libass.",
		);
	}
	opts.onStatus?.("Burning subtitles into the picture (re-encoding, may take a while)…");
	const outPath = outputPathFor(videoPath, `${lang}.burned`);
	// The subtitles filter parses its argument; escape the chars it treats
	// specially in filenames (\ : ' ,).
	const escaped = subtitlePath.replace(/\\/g, "\\\\").replace(/([':,])/g, "\\$1");
	const r = await runProcess(
		opts.bin ?? "ffmpeg",
		["-y", "-hide_banner", "-i", videoPath, "-vf", `subtitles=${escaped}`, "-c:a", "copy", outPath],
		opts,
	);
	if (r.code !== 0) throw new Error(classifyFfmpegError(r.stderr, r.code));
	let size = 0;
	try {
		size = (await stat(outPath)).size;
	} catch {
		size = 0;
	}
	if (size === 0)
		throw new Error("ffmpeg produced no output file (silent failure), burn-in failed.");
	return outPath;
}
