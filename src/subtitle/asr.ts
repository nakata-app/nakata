/**
 * Whisper ASR, used when a video ships no usable subtitle track. The
 * openai-whisper CLI writes an .srt with segment timings into --output_dir;
 * we diff the directory to find it (whisper names files after the input) and
 * parse it with our own SRT parser so the rest of the pipeline sees the exact
 * same Cue model.
 *
 * ASR timings are approximations of real speech, so downstream cues keep them
 * as-is, translation still never touches timings.
 *
 * Messages anglicized. Verified offline against the real whisper binary
 * (say → ffmpeg → whisper produced a correct SRT).
 */

import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { type RunOptions, runProcess } from "./proc.ts";
import { parseSrt } from "./srt.ts";
import type { ParseResult } from "./types.ts";

export interface TranscribeOptions extends RunOptions {
	/** Whisper model size. "small" balances speed/quality on CPU. */
	model?: string;
	/** ISO-639-1 source language; omit → whisper auto-detects. */
	language?: string;
	/** Where whisper writes its output files. */
	outDir: string;
}

/** Map raw whisper failure output to one actionable message. */
export function classifyWhisperError(
	stderr: string,
	code: number | null,
): string {
	// Check our own explicit [timeout] marker FIRST: the timeout message ends in
	// "killed", which the memory/hardware regex below also matches, a timeout must
	// win over that heuristic.
	if (/\[timeout\]/.test(stderr))
		return "whisper exceeded the time limit, normal for long videos; try a smaller model or a longer timeout.";
	const s = stderr.toLowerCase();
	if (/no such file|command not found|enoent/.test(s))
		return "whisper not found, install it with `brew install openai-whisper`.";
	if (/unable to load|failed to load audio|invalid data|does not exist/.test(s))
		return "Could not read the audio file, the download may be corrupt; try downloading again.";
	if (/cuda|mps|out of memory|killed/.test(s))
		return "whisper crashed on a memory/hardware error, try a smaller model (e.g. base instead of small).";
	const tail = stderr.trim().split("\n").slice(-2).join(" ").slice(0, 200);
	return `whisper failed (exit code ${code ?? "?"}). Detail: ${tail}`;
}

/**
 * Transcribe an audio file to timed cues. Throws with a classified message
 * on any failure; an empty transcript (silent video, music-only) is also an
 * error, the caller must know there is nothing to translate.
 */
export async function transcribe(
	audioPath: string,
	opts: TranscribeOptions,
): Promise<ParseResult> {
	opts.onStatus?.(`Transcribing audio (whisper ${opts.model ?? "small"})…`);
	const before = new Set(await readdir(opts.outDir));
	const args = [
		audioPath,
		"--output_format",
		"srt",
		"--output_dir",
		opts.outDir,
		"--model",
		opts.model ?? "small",
		"--verbose",
		"False",
	];
	if (opts.language) args.push("--language", opts.language);

	const r = await runProcess(opts.bin ?? "whisper", args, opts);
	if (r.code !== 0) throw new Error(classifyWhisperError(r.stderr, r.code));

	const after = await readdir(opts.outDir);
	const created = after.filter((f) => !before.has(f) && f.endsWith(".srt"));
	if (created.length === 0)
		throw new Error(
			"whisper produced no .srt, check the output directory and the audio file.",
		);
	const srtPath = path.join(opts.outDir, created[0]!);
	const parsed = parseSrt(await readFile(srtPath, "utf-8"));
	if (parsed.cues.length === 0)
		throw new Error(
			"whisper returned an empty transcript (the video may have no speech), nothing to translate.",
		);
	return parsed;
}
