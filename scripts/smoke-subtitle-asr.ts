#!/usr/bin/env bun
// Smoke test: the subtitle ASR + process layer (src/subtitle/{proc,asr}.ts).
// Hermetic, transcribe() is driven by a STUB whisper binary (opts.bin override),
// so no real whisper/network is needed (the real whisper path was verified offline
// separately: say -> ffmpeg -> whisper produced a correct SRT). Guards: stderr
// classification, child-process capture + timeout-kill, and the directory-diff
// that locates whisper's output .srt.

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyWhisperError, transcribe } from "../src/subtitle/asr.ts";
import { runProcess } from "../src/subtitle/proc.ts";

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

// Write an executable /bin/sh stub that parses --output_dir and runs `body`
// (with $OUT bound to that dir). Returns the stub path.
function makeStub(root: string, name: string, body: string): string {
	const p = join(root, name);
	writeFileSync(
		p,
		`#!/bin/sh\nOUT=""\nwhile [ $# -gt 0 ]; do\n  if [ "$1" = "--output_dir" ]; then shift; OUT="$1"; fi\n  shift\ndone\n${body}\n`,
	);
	chmodSync(p, 0o755);
	return p;
}

async function main(): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), "svelka-asr-"));
	try {
		// ── classifyWhisperError (pure) ──────────────────────────────────────────
		check("classify: not found", classifyWhisperError("command not found: whisper", 127).includes("brew install"));
		check("classify: enoent", classifyWhisperError("spawn whisper ENOENT", null).includes("not found"));
		check("classify: bad audio", classifyWhisperError("Failed to load audio: invalid data", 1).includes("Could not read"));
		check("classify: memory", classifyWhisperError("RuntimeError: out of memory", null).includes("smaller model"));
		check("classify: timeout marker", classifyWhisperError("\n[timeout] process exceeded time limit, killed", null).includes("time limit"));
		check("classify: generic carries exit code", classifyWhisperError("some weird failure", 2).includes("exit code 2"));

		// ── runProcess ───────────────────────────────────────────────────────────
		{
			const r = await runProcess("/bin/echo", ["hello world"]);
			check("runProcess captures stdout + exit 0", r.code === 0 && r.stdout.includes("hello world"));
		}
		{
			const r = await runProcess("/bin/sh", ["-c", "echo oops >&2; exit 3"]);
			check("runProcess captures stderr + nonzero code", r.code === 3 && r.stderr.includes("oops"));
		}
		{
			const r = await runProcess("/usr/bin/this-binary-does-not-exist-xyz", []);
			check("runProcess returns code null when spawn fails", r.code === null);
		}
		{
			const start = Date.now();
			const r = await runProcess("/bin/sleep", ["5"], { timeoutMs: 200 });
			const elapsed = Date.now() - start;
			check("runProcess kills on timeout (marker + code null)", r.code === null && r.stderr.includes("[timeout]"));
			check("runProcess timeout returns promptly (<3s)", elapsed < 3000);
		}

		// ── transcribe via stub whisper ──────────────────────────────────────────
		{
			const stub = makeStub(root, "ok-whisper", `printf '1\\n00:00:01,000 --> 00:00:02,000\\nstub speech\\n' > "$OUT/out.srt"`);
			const r = await transcribe(join(root, "audio.wav"), { bin: stub, outDir: root, model: "tiny" });
			check("transcribe parses the stub-produced .srt", r.cues.length === 1 && r.cues[0]?.text === "stub speech");
			check("transcribe maps timings into the Cue model", r.cues[0]?.startMs === 1000 && r.cues[0]?.endMs === 2000);
		}
		{
			let threw = "";
			const stub = makeStub(root, "fail-whisper", `echo "out of memory" >&2; exit 1`);
			try { await transcribe(join(root, "a2.wav"), { bin: stub, outDir: root }); }
			catch (e) { threw = e instanceof Error ? e.message : String(e); }
			check("transcribe throws a classified error on nonzero exit", threw.includes("smaller model"));
		}
		{
			let threw = "";
			const stub = makeStub(root, "nosrt-whisper", `exit 0`); // writes nothing
			try { await transcribe(join(root, "a3.wav"), { bin: stub, outDir: root }); }
			catch (e) { threw = e instanceof Error ? e.message : String(e); }
			check("transcribe throws when no .srt is produced", threw.includes("no .srt"));
		}
		{
			let threw = "";
			const stub = makeStub(root, "empty-whisper", `printf '' > "$OUT/empty.srt"`);
			try { await transcribe(join(root, "a4.wav"), { bin: stub, outDir: root }); }
			catch (e) { threw = e instanceof Error ? e.message : String(e); }
			check("transcribe throws on an empty transcript", threw.includes("empty transcript"));
		}
		{
			// onStatus is invoked so the TUI can narrate progress.
			let status = "";
			const stub = makeStub(root, "status-whisper", `printf '1\\n00:00:00,000 --> 00:00:01,000\\nx\\n' > "$OUT/s.srt"`);
			await transcribe(join(root, "a5.wav"), { bin: stub, outDir: root, onStatus: (m) => { status = m; } });
			check("transcribe reports progress via onStatus", status.toLowerCase().includes("transcrib"));
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
	console.error(`\nsmoke-subtitle-asr: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
