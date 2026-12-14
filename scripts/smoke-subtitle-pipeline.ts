#!/usr/bin/env bun
// Smoke test: the end-to-end subtitle pipeline (src/subtitle/pipeline.ts).
// Every external process is a STUB binary and the LLM is a FAKE completer, so the
// whole orchestration (probe → subs|asr → glossary → translate → condense →
// layout → audit → write → mux) runs with no network, no LLM, no money. The real
// live run (real YouTube + real LLM) is gated on approval at the command layer.

import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dedupeRollingCaptions, runSubtitleJob } from "../src/subtitle/pipeline.ts";
import { type Completer } from "../src/subtitle/translate.ts";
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

function makeStub(root: string, name: string, body: string): string {
	const p = join(root, name);
	writeFileSync(p, `#!/bin/sh\n${body}\n`);
	chmodSync(p, 0o755);
	return p;
}

// Smart yt-dlp stub (see smoke-subtitle-download): -J prints $YTDLP_META; downloads
// write a file into the -o dir per the flags.
const YT_STUB = `
OFILE=""; ISJ=0; SUBS=0; AUDIO=0; VIDEO=0; prev=""
for a in "$@"; do
  case "$a" in
    -J) ISJ=1 ;;
    --write-subs|--write-auto-subs) SUBS=1 ;;
    bestaudio) AUDIO=1 ;;
    --merge-output-format) VIDEO=1 ;;
  esac
  if [ "$prev" = "-o" ]; then OFILE="$a"; fi
  prev="$a"
done
if [ "$ISJ" = "1" ]; then printf '%s' "$YTDLP_META"; exit 0; fi
DIR=$(dirname "$OFILE")
if [ "$SUBS" = "1" ]; then printf '1\\n00:00:01,000 --> 00:00:02,000\\nhello world\\n' > "$DIR/clip.srt"; fi
if [ "$AUDIO" = "1" ]; then printf 'a' > "$DIR/clip.m4a"; fi
if [ "$VIDEO" = "1" ]; then printf 'v' > "$DIR/clip.mp4"; fi
exit 0
`;
// whisper stub: writes an .srt into --output_dir.
const WHISPER_STUB = `
OUT=""; prev=""
for a in "$@"; do if [ "$prev" = "--output_dir" ]; then OUT="$a"; fi; prev="$a"; done
printf '1\\n00:00:01,000 --> 00:00:02,000\\nfrom asr\\n' > "$OUT/asr.srt"
exit 0
`;
// ffmpeg stub: writes its last arg (output path).
const FFMPEG_STUB = `OUT=""; for a in "$@"; do OUT="$a"; done; printf 'subbed' > "$OUT"; exit 0`;

// Fake completer: glossary call → minimal JSON; translate/condense → echo lines.
const fakeCompleter: Completer = async (sys, user) => {
	if (/ONLY JSON|translation bible/.test(sys)) return '{"names":[],"terms":{},"address":"","style":""}';
	const out: string[] = [];
	for (const line of user.split("\n")) {
		const m = line.match(/^\s*(\d+)\)\s*(?:\[[^\]]*\]\s*)?(.*)$/);
		if (m && m[2]!.trim()) out.push(`${m[1]}) ${m[2]!.trim()}`);
	}
	return out.join("\n");
};

const cue = (i: number, a: number, b: number, text: string): Cue => ({ index: i, startMs: a, endMs: b, text });

async function main(): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), "svelka-pipe-"));
	try {
		// ── dedupeRollingCaptions (pure) ─────────────────────────────────────────
		const rolling = [
			cue(1, 0, 1000, "line A"),
			cue(2, 1000, 2000, "line A\nline B"),
			cue(3, 2000, 3000, "line B\nline C"),
		];
		const deduped = dedupeRollingCaptions(rolling);
		check("dedupe drops repeated rolling lines", deduped.map((c) => c.text).join(" | ") === "line A | line B | line C");
		check("dedupe re-indexes sequentially", deduped.every((c, i) => c.index === i + 1));
		const pureRepeat = dedupeRollingCaptions([cue(1, 0, 1000, "same"), cue(2, 1000, 4000, "same")]);
		check("dedupe collapses a pure repeat and extends display time", pureRepeat.length === 1 && pureRepeat[0]?.endMs === 4000);

		const yt = makeStub(root, "yt", YT_STUB);
		const wh = makeStub(root, "wh", WHISPER_STUB);
		const ff = makeStub(root, "ff", FFMPEG_STUB);

		// ── URL with manual subs ─────────────────────────────────────────────────
		{
			const out = mkdtempSync(join(root, "manual-"));
			process.env.YTDLP_META = JSON.stringify({ title: "My Vid", language: "en", subtitles: { en: [{}] } });
			const r = await runSubtitleJob({
				url: "http://x", targetLang: "Turkish", langCode: "tur", outDir: out, embed: "none",
				completer: fakeCompleter, ytdlpBin: yt, whisperBin: wh,
			});
			check("manual-subs job reports sourceKind=manual", r.sourceKind === "manual");
			check("manual-subs job produces cues", r.cueCount === 1);
			check("manual-subs job writes .srt + .ass", existsSync(r.srtPath) && existsSync(r.assPath));
			check("written .srt carries the (echo-translated) cue text", readFileSync(r.srtPath, "utf8").includes("hello world"));
			check("written .ass is a valid ASS document", readFileSync(r.assPath, "utf8").includes("[Events]"));
		}

		// ── URL with only auto-captions → warning + dedupe path ──────────────────
		{
			const out = mkdtempSync(join(root, "auto-"));
			process.env.YTDLP_META = JSON.stringify({ title: "Auto", language: "en", automatic_captions: { en: [{}] } });
			const r = await runSubtitleJob({
				url: "http://x", targetLang: "Turkish", langCode: "tur", outDir: out, embed: "none",
				completer: fakeCompleter, ytdlpBin: yt, whisperBin: wh,
			});
			check("auto-caption job reports sourceKind=auto", r.sourceKind === "auto");
			check("auto-caption job warns about non-manual subs", r.warnings.some((w) => w.includes("auto-captions")));
		}

		// ── URL with no subs → ASR fallback ──────────────────────────────────────
		{
			const out = mkdtempSync(join(root, "asr-"));
			process.env.YTDLP_META = JSON.stringify({ title: "Silent", language: "en" });
			const r = await runSubtitleJob({
				url: "http://x", targetLang: "Turkish", langCode: "tur", outDir: out, embed: "none",
				completer: fakeCompleter, ytdlpBin: yt, whisperBin: wh,
			});
			check("no-subs job falls back to ASR (sourceKind=asr)", r.sourceKind === "asr");
			check("ASR job warns timings are approximate", r.warnings.some((w) => w.includes("no subtitles")));
			check("ASR job writes the transcribed cue", readFileSync(r.srtPath, "utf8").includes("from asr"));
		}

		// ── local media file → ASR, no network, with soft embed ──────────────────
		{
			const out = mkdtempSync(join(root, "local-"));
			const media = join(out, "myclip.wav");
			writeFileSync(media, "fake-audio");
			const r = await runSubtitleJob({
				localMediaPath: media, targetLang: "Turkish", langCode: "tur", outDir: out, embed: "soft",
				completer: fakeCompleter, whisperBin: wh, ffmpegBin: ff,
			});
			check("local-file job uses ASR", r.sourceKind === "asr");
			check("local-file job warns it's a local file", r.warnings.some((w) => w.includes("Local media file")));
			check("local-file soft embed produces an output video", !!r.outputPath && existsSync(r.outputPath));
			check("local-file embed reuses the local file (no download)", r.videoPath === media);
		}

		// ── guard: neither url nor localMediaPath ────────────────────────────────
		{
			let threw = "";
			try {
				await runSubtitleJob({ targetLang: "Turkish", langCode: "tur", outDir: join(root, "none-"), embed: "none", completer: fakeCompleter });
			} catch (e) { threw = e instanceof Error ? e.message : String(e); }
			check("job throws without a url or localMediaPath", threw.includes("url or a localMediaPath"));
		}
	} finally {
		delete process.env.YTDLP_META;
		rmSync(root, { recursive: true, force: true });
	}
	console.error(`\nsmoke-subtitle-pipeline: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
