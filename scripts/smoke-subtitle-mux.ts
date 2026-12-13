#!/usr/bin/env bun
// Smoke test: the subtitle output layer, ASS writer (src/subtitle/ass.ts, pure)
// and ffmpeg mux (src/subtitle/mux.ts). Pure helpers are unit-tested; the IO
// functions are driven by STUB ffmpeg binaries (opts.bin override) so the suite
// stays hermetic. The real-ffmpeg soft-mux is verified live separately.

import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_ASS_STYLE,
	formatAssTime,
	hexToAssColor,
	sanitizeAssText,
	toAss,
} from "../src/subtitle/ass.ts";
import {
	burnIn,
	classifyFfmpegError,
	hasSubtitlesFilter,
	muxSoft,
	outputPathFor,
	probeBurnSupport,
	subCodecFor,
} from "../src/subtitle/mux.ts";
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

async function main(): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), "svelka-mux-"));
	try {
		// ── ass: hexToAssColor (BGR order) ───────────────────────────────────────
		check("hexToAssColor reorders RGB→BGR", hexToAssColor("#FF8800") === "&H000088FF");
		check("hexToAssColor tolerates no leading #", hexToAssColor("00FF00") === "&H0000FF00");
		check("hexToAssColor falls back to white on garbage", hexToAssColor("nope") === "&H00FFFFFF");

		// ── ass: formatAssTime (centiseconds) ────────────────────────────────────
		check("formatAssTime renders H:MM:SS.cc", formatAssTime(3_723_460) === "1:02:03.46");
		check("formatAssTime clamps negatives", formatAssTime(-10) === "0:00:00.00");

		// ── ass: sanitizeAssText (override-tag injection guard) ───────────────────
		check("sanitizeAssText neutralizes braces", sanitizeAssText("{\\an8}hi") === "(\\an8)hi");
		check("sanitizeAssText converts newlines to \\N", sanitizeAssText("a\nb") === "a\\Nb");

		// ── ass: toAss document ──────────────────────────────────────────────────
		const cues: Cue[] = [
			{ index: 2, startMs: 3000, endMs: 4000, text: "second" },
			{ index: 1, startMs: 1000, endMs: 2000, text: "first {bad}" },
		];
		const ass = toAss(cues);
		check("toAss emits required sections", ass.includes("[Script Info]") && ass.includes("[V4+ Styles]") && ass.includes("[Events]"));
		check("toAss orders dialogue by start time", ass.indexOf("first") < ass.indexOf("second"));
		check("toAss sanitizes dialogue braces", ass.includes("first (bad)") && !ass.includes("first {bad}"));
		check("toAss honors a style override", toAss(cues, { fontName: "Comic Sans" }).includes("Comic Sans"));
		check("toAss default style is applied", ass.includes(DEFAULT_ASS_STYLE.fontName));

		// ── mux pure helpers ─────────────────────────────────────────────────────
		check("subCodecFor mp4 → mov_text", subCodecFor(".mp4") === "mov_text");
		check("subCodecFor mkv → srt", subCodecFor(".mkv") === "srt");
		check("subCodecFor webm falls back to srt", subCodecFor(".webm") === "srt");
		check("outputPathFor keeps mp4 container", outputPathFor("/a/clip.mp4", "tur") === "/a/clip.tur.subbed.mp4");
		check("outputPathFor routes webm → mkv", outputPathFor("/a/clip.webm", "tur") === "/a/clip.tur.subbed.mkv");
		check("hasSubtitlesFilter true when present", hasSubtitlesFilter(" T.. subtitles      V->V       Render text subtitles"));
		check("hasSubtitlesFilter false when absent", !hasSubtitlesFilter(" T.. scale            V->V       Scale the input"));

		// ── mux classify (timeout marker wins over generic) ──────────────────────
		check("classifyFfmpeg: timeout marker first", classifyFfmpegError("\n[timeout] process exceeded time limit, killed", null).includes("time limit"));
		check("classifyFfmpeg: not found", classifyFfmpegError("ffmpeg: command not found", 127).includes("brew install ffmpeg"));
		check("classifyFfmpeg: container codec", classifyFfmpegError("Could not find tag for codec", 1).includes(".mkv"));
		check("classifyFfmpeg: generic carries code", classifyFfmpegError("weird", 5).includes("exit code 5"));

		// ── muxSoft via stub ffmpeg (writes its LAST arg = output path) ───────────
		{
			const video = join(root, "v.mp4");
			const sub = join(root, "v.srt");
			writeFileSync(video, "fake-video");
			writeFileSync(sub, "1\n00:00:01,000 --> 00:00:02,000\nhi\n");
			const stub = makeStub(root, "ok-ffmpeg", `OUT=""; for a in "$@"; do OUT="$a"; done; printf 'subbed-bytes' > "$OUT"`);
			const out = await muxSoft(video, sub, "tur", { bin: stub });
			check("muxSoft returns the container-correct output path", out === outputPathFor(video, "tur"));
			check("muxSoft output file exists and is non-empty", existsSync(out) && statSync(out).size > 0);
		}
		{
			// Distinct video path per case so a prior case's output file can't leak in.
			let threw = "";
			const stub = makeStub(root, "fail-ffmpeg", `echo "Could not find tag for codec" >&2; exit 1`);
			try { await muxSoft(join(root, "vfail.mp4"), join(root, "v.srt"), "tur", { bin: stub }); }
			catch (e) { threw = e instanceof Error ? e.message : String(e); }
			check("muxSoft throws a classified error on failure", threw.includes(".mkv"));
		}
		{
			let threw = "";
			const stub = makeStub(root, "silent-ffmpeg", `exit 0`); // exits ok, writes nothing
			try { await muxSoft(join(root, "vsilent.mp4"), join(root, "v.srt"), "tur", { bin: stub }); }
			catch (e) { threw = e instanceof Error ? e.message : String(e); }
			check("muxSoft catches a silent failure (no output file)", threw.includes("silent failure"));
		}

		// ── probeBurnSupport via stub ────────────────────────────────────────────
		{
			const yes = makeStub(root, "ff-has-sub", `echo " T.. subtitles      V->V       Render text subtitles"`);
			const no = makeStub(root, "ff-no-sub", `echo " T.. scale            V->V       Scale"`);
			check("probeBurnSupport true when libass present", (await probeBurnSupport({ bin: yes })) === true);
			check("probeBurnSupport false when libass absent", (await probeBurnSupport({ bin: no })) === false);
		}

		// ── burnIn refuses honestly when libass is missing ───────────────────────
		{
			let threw = "";
			const no = makeStub(root, "ff-burn-nolibass", `echo " T.. scale  V->V  Scale"`);
			try { await burnIn(join(root, "v.mp4"), join(root, "v.ass"), "tur", { bin: no }); }
			catch (e) { threw = e instanceof Error ? e.message : String(e); }
			check("burnIn refuses honestly without libass", threw.includes("does not support burn-in"));
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
	console.error(`\nsmoke-subtitle-mux: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
