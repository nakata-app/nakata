#!/usr/bin/env bun

// Smoke test: local MT path (src/subtitle/localmt.ts) + the /subtitle --local flag.
// Hermetic, translateCuesLocal is driven by a FAKE runner (no Python, no model
// download). The real Opus-MT subprocess was verified offline separately
// (scripts/mt_translate.py produced correct EN->TR for a real cue sample).
// Guards: alignment/count-mismatch fallback, nonzero-exit fallback, internal
// newline collapse, blank/empty handling, and the --local arg parse.

import { parseSubtitleArgs } from "../src/commands/builtin/subtitle.ts";
import { type LocalMTRunner, translateCuesLocal } from "../src/subtitle/localmt.ts";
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

const cue = (index: number, text: string): Cue => ({
	index,
	startMs: index * 1000,
	endMs: index * 1000 + 800,
	text,
});

async function main() {
	// 1. Happy path: runner returns one TR line per cue, in order.
	{
		const cues = [cue(1, "Hello world"), cue(2, "Goodbye")];
		const runner: LocalMTRunner = async () => ({
			stdout: "Merhaba dünya\nGüle güle\n",
			stderr: "",
			code: 0,
		});
		const r = await translateCuesLocal(cues, runner);
		check("happy: text replaced", r.cues[0]!.text === "Merhaba dünya" && r.cues[1]!.text === "Güle güle");
		check("happy: timings preserved", r.cues[0]!.startMs === 1000 && r.cues[1]!.endMs === 2800);
		check("happy: no warnings", r.warnings.length === 0);
	}

	// 2. Count mismatch -> keep original text + warning (never misalign).
	{
		const cues = [cue(1, "one"), cue(2, "two")];
		const runner: LocalMTRunner = async () => ({ stdout: "bir\n", stderr: "", code: 0 });
		const r = await translateCuesLocal(cues, runner);
		check("mismatch: original kept", r.cues[0]!.text === "one" && r.cues[1]!.text === "two");
		check("mismatch: warned", r.warnings.some((w) => /lines for 2 cues/.test(w)));
	}

	// 3. Nonzero exit -> keep original + warning.
	{
		const cues = [cue(1, "x")];
		const runner: LocalMTRunner = async () => ({ stdout: "", stderr: "boom", code: 3 });
		const r = await translateCuesLocal(cues, runner);
		check("fail: original kept", r.cues[0]!.text === "x");
		check("fail: warned with exit", r.warnings.some((w) => /exit 3/.test(w)));
	}

	// 4. Internal newlines collapsed to one line before sending (count stays stable).
	{
		const cues = [cue(1, "line a\nline b"), cue(2, "solo")];
		let seen = "";
		const runner: LocalMTRunner = async (input) => {
			seen = input;
			return { stdout: "A\nB\n", stderr: "", code: 0 };
		};
		await translateCuesLocal(cues, runner);
		check("collapse: 2 input lines for 2 cues", seen.split("\n").length === 2);
		check("collapse: newline became space", seen.split("\n")[0] === "line a line b");
	}

	// 5. Empty translated line -> keep that cue's original text.
	{
		const cues = [cue(1, "keep me"), cue(2, "two")];
		const runner: LocalMTRunner = async () => ({ stdout: "\niki\n", stderr: "", code: 0 });
		const r = await translateCuesLocal(cues, runner);
		check("empty-line: original kept for blank", r.cues[0]!.text === "keep me");
		check("empty-line: other translated", r.cues[1]!.text === "iki");
	}

	// 6. Empty cue list -> no runner call, no warnings.
	{
		let called = false;
		const runner: LocalMTRunner = async () => {
			called = true;
			return { stdout: "", stderr: "", code: 0 };
		};
		const r = await translateCuesLocal([], runner);
		check("empty: runner not called", !called && r.cues.length === 0 && r.warnings.length === 0);
	}

	// 7. --local arg parse.
	{
		const a = parseSubtitleArgs("https://youtu.be/x --local");
		check("parse: --local true", a.ok === true && a.value.local === true);
		const b = parseSubtitleArgs("https://youtu.be/x");
		check("parse: default false", b.ok === true && b.value.local === false);
		const c = parseSubtitleArgs("https://youtu.be/x yerel");
		check("parse: yerel alias true", c.ok === true && c.value.local === true);
	}

	console.error(`\nsmoke-localmt: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
