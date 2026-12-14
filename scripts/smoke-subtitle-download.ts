#!/usr/bin/env bun
// Smoke test: the yt-dlp download layer (src/subtitle/download.ts). Pure decision
// functions (pickSubtitleTrack, classifyYtDlpError) are unit-tested; probe/download
// run against a STUB yt-dlp binary (opts.bin override) so NO real YouTube fetch
// happens, the suite is hermetic. Live download is gated on approval at the
// command layer; here only the stub-driven contract is verified.

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	classifyYtDlpError,
	downloadAudio,
	downloadSubtitle,
	downloadVideo,
	pickSubtitleTrack,
	probeVideo,
	type VideoMeta,
} from "../src/subtitle/download.ts";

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

// A stub yt-dlp: for `-J` it prints $YTDLP_META; for a download it parses `-o`
// (dirname = outDir) and writes a file with the right extension per the flags.
const SMART_STUB = `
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
if [ "$SUBS" = "1" ]; then printf '1\\n00:00:01,000 --> 00:00:02,000\\nhi\\n' > "$DIR/clip.srt"; printf 'WEBVTT\\n' > "$DIR/clip.vtt"; fi
if [ "$AUDIO" = "1" ]; then printf 'a' > "$DIR/clip.m4a"; fi
if [ "$VIDEO" = "1" ]; then printf 'v' > "$DIR/clip.mp4"; fi
exit 0
`;

async function main(): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), "svelka-dl-"));
	try {
		// ── pickSubtitleTrack (pure) ─────────────────────────────────────────────
		check("pick: manual in original language wins", JSON.stringify(pickSubtitleTrack({ language: "en", subtitles: { en: [{}], fr: [{}] }, automatic_captions: { en: [{}] } })) === JSON.stringify({ lang: "en", kind: "manual" }));
		check("pick: manual matches a regional variant (en → en-US)", pickSubtitleTrack({ language: "en", subtitles: { "en-US": [{}] } })?.lang === "en-US");
		check("pick: preferred lang when original has no manual", pickSubtitleTrack({ language: "ja", subtitles: { fr: [{}], de: [{}] } }, ["de"])?.lang === "de");
		check("pick: first manual when nothing preferred matches", pickSubtitleTrack({ subtitles: { fr: [{}], de: [{}] } })?.kind === "manual");
		check("pick: auto in original language when no manual", JSON.stringify(pickSubtitleTrack({ language: "en", automatic_captions: { en: [{}] } })) === JSON.stringify({ lang: "en", kind: "auto" }));
		check("pick: foreign-only auto loses to ASR (null)", pickSubtitleTrack({ language: "en", automatic_captions: { fr: [{}] } }) === null);
		check("pick: nothing available → null", pickSubtitleTrack({}) === null);

		// ── classifyYtDlpError (pure) ────────────────────────────────────────────
		check("classify: private video", classifyYtDlpError("ERROR: Private video. Sign in to confirm", 1).includes("private"));
		check("classify: unavailable", classifyYtDlpError("ERROR: Video unavailable", 1).includes("not found"));
		check("classify: geo restricted", classifyYtDlpError("not available in your country", 1).includes("geo-restricted"));
		check("classify: 403", classifyYtDlpError("HTTP Error 403: Forbidden", 1).includes("403"));
		check("classify: unsupported url", classifyYtDlpError("ERROR: Unsupported URL: http://x", 1).includes("supported video link"));
		check("classify: network", classifyYtDlpError("Temporary failure in name resolution", 1).includes("Network error"));
		check("classify: not found", classifyYtDlpError("sh: yt-dlp: command not found", 127).includes("pip3 install"));
		check("classify: timeout marker first", classifyYtDlpError("\n[timeout] process exceeded time limit, killed", null).includes("time limit"));
		check("classify: generic suggests -U", classifyYtDlpError("weird error", 2).includes("yt-dlp -U"));

		// ── probeVideo via stub ──────────────────────────────────────────────────
		{
			const meta: VideoMeta = { id: "abc", title: "Demo", language: "en", subtitles: { en: [{}] } };
			process.env.YTDLP_META = JSON.stringify(meta);
			const stub = makeStub(root, "yt-ok", SMART_STUB);
			const r = await probeVideo("http://x", { bin: stub });
			check("probeVideo parses metadata JSON", r.title === "Demo" && r.language === "en" && !!r.subtitles?.en);
		}
		{
			process.env.YTDLP_META = "this is not json";
			const stub = makeStub(root, "yt-badjson", SMART_STUB);
			let threw = "";
			try { await probeVideo("http://x", { bin: stub }); } catch (e) { threw = e instanceof Error ? e.message : String(e); }
			check("probeVideo throws on invalid metadata", threw.includes("invalid metadata"));
		}
		{
			const stub = makeStub(root, "yt-fail", `echo "ERROR: Private video. Sign in to confirm" >&2; exit 1`);
			let threw = "";
			try { await probeVideo("http://x", { bin: stub }); } catch (e) { threw = e instanceof Error ? e.message : String(e); }
			check("probeVideo throws a classified error on failure", threw.includes("private"));
		}

		// ── downloadSubtitle via stub (writes both .srt and .vtt → prefers .srt) ──
		{
			const dir = mkdtempSync(join(root, "subs-"));
			const stub = makeStub(root, "yt-subs", SMART_STUB);
			const p = await downloadSubtitle("http://x", { lang: "en", kind: "manual" }, dir, { bin: stub });
			check("downloadSubtitle returns the .srt (preferred over .vtt)", p.endsWith("clip.srt"));
		}
		{
			const dir = mkdtempSync(join(root, "subs-empty-"));
			const stub = makeStub(root, "yt-nosubs", `exit 0`); // writes nothing
			let threw = "";
			try { await downloadSubtitle("http://x", { lang: "en", kind: "auto" }, dir, { bin: stub }); } catch (e) { threw = e instanceof Error ? e.message : String(e); }
			check("downloadSubtitle throws when no subtitle file appears", threw.includes("no subtitle file"));
		}

		// ── downloadAudio / downloadVideo via stub ───────────────────────────────
		{
			const dir = mkdtempSync(join(root, "aud-"));
			const stub = makeStub(root, "yt-aud", SMART_STUB);
			const p = await downloadAudio("http://x", dir, { bin: stub });
			check("downloadAudio returns the produced audio file", p.endsWith("clip.m4a"));
		}
		{
			const dir = mkdtempSync(join(root, "vid-"));
			const stub = makeStub(root, "yt-vid", SMART_STUB);
			const p = await downloadVideo("http://x", dir, { bin: stub });
			check("downloadVideo returns the produced video file", p.endsWith("clip.mp4"));
		}
		{
			const dir = mkdtempSync(join(root, "vid-fail-"));
			const stub = makeStub(root, "yt-vid-fail", `echo "ERROR: Video unavailable" >&2; exit 1`);
			let threw = "";
			try { await downloadVideo("http://x", dir, { bin: stub }); } catch (e) { threw = e instanceof Error ? e.message : String(e); }
			check("downloadVideo throws a classified error on failure", threw.includes("not found"));
		}
	} finally {
		delete process.env.YTDLP_META;
		rmSync(root, { recursive: true, force: true });
	}
	console.error(`\nsmoke-subtitle-download: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
