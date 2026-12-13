// Smoke test for the wake-word pure logic: utterance normalization, exact
// stop-phrase matching, and wake-config defaults/merge. No audio hardware, no
// child process: these are the pure units the continuous voice loop relies on.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	DEFAULT_WAKE_CONFIG,
	isStopPhrase,
	normalizeUtterance,
	type WakeConfig,
} from "../src/voice/wake.ts";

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

console.error("[1] normalizeUtterance");
check("lowercases", normalizeUtterance("STOP") === "stop");
check("strips punctuation", normalizeUtterance("stop!") === "stop");
check("collapses whitespace", normalizeUtterance("  hey   svelka  ") === "hey svelka");
check("keeps digits", normalizeUtterance("agent 47") === "agent 47");
check("empty stays empty", normalizeUtterance("   ") === "");

console.error("[2] isStopPhrase (EXACT match, not contains)");
check("exact 'stop' matches", isStopPhrase("stop", ["stop"]));
check("'Stop.' matches (case+punct)", isStopPhrase("Stop.", ["stop"]));
check("'please stop now' does NOT match", !isStopPhrase("please stop now", ["stop"]));
check("'stopwatch' does NOT match", !isStopPhrase("stopwatch", ["stop"]));
check("multiple stop phrases", isStopPhrase("quit", ["stop", "quit"]));
check("no phrases never matches", !isStopPhrase("stop", []));
check("empty utterance never matches", !isStopPhrase("", ["stop"]));

console.error("[3] DEFAULT_WAKE_CONFIG");
check("default phrase is 'hey svelka'", DEFAULT_WAKE_CONFIG.phrase === "hey svelka");
check("default sensitivity 0.6", DEFAULT_WAKE_CONFIG.sensitivity === 0.6);
check("default stop phrase is ['stop']", DEFAULT_WAKE_CONFIG.stopPhrases.join(",") === "stop");
check("default maxSilent 3", DEFAULT_WAKE_CONFIG.maxSilent === 3);

console.error("[4] config merge (partial override keeps defaults)");
const merged: WakeConfig = { ...DEFAULT_WAKE_CONFIG, phrase: "computer" };
check("override phrase", merged.phrase === "computer");
check("merge keeps default sensitivity", merged.sensitivity === 0.6);
check("merge keeps default maxSilent", merged.maxSilent === 3);

// [5] Temp-WAV cleanup guard (regression). recordVad writes its own WAV and
// returns it as result.path; the wake loop MUST delete that exact file, not a
// never-created `svelka-wake-*.wav`. The old code leaked one recording per
// utterance. This is a source-level guard: the loop must track and remove the
// recorded path, and must not reintroduce the dead `svelka-wake-` temp name.
console.error("[5] temp WAV cleanup (no per-utterance leak)");
{
	const src = readFileSync(join(import.meta.dirname, "..", "src", "voice", "wake.ts"), "utf8");
	check("records the real recordVad path", src.includes("recordedWav = result.path"));
	check("finally removes the recorded path", /rmSync\(recordedWav,/.test(src));
	check("no dead 'svelka-wake-' temp name", !src.includes("svelka-wake-"));
}

console.error(`\nsmoke-voice-wake: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
