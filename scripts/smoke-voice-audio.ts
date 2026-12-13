#!/usr/bin/env bun
// Smoke test for buildCommand() in src/voice/audio.ts: the pure command-template
// to argv expansion used by the voice recorder/player. The source comment calls
// it out as "pure + testable"; the recordTo/play wrappers spawn platform binaries
// and are out of scope (they need a real audio device). 0 coverage before this.
//
// The load-bearing property is an argv-injection boundary: the template is
// tokenised on whitespace FIRST, then the placeholder is substituted WITHIN each
// token, so a substituted path that contains spaces stays a SINGLE argv element
// (it cannot split into extra arguments). Every value was captured with a bun
// probe first. Pure ASCII.
//
// Pins: a path with spaces stays one argv element; runs of whitespace and
// leading/trailing whitespace collapse (split /\s+/ then filter Boolean); tabs
// and newlines count as whitespace; multiple placeholders in one token are all
// replaced (replaceAll); a template with no placeholder passes through unchanged;
// an empty or whitespace-only template yields []; the placeholder matches only
// its literal substring within a token.

import { buildCommand } from "../src/voice/audio.ts";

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
const eq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

function main(): void {
	check("a single placeholder is substituted in place", eq(buildCommand("afplay {in}", "{in}", "/tmp/a.wav"), ["afplay", "/tmp/a.wav"]));

	// The security property: a path with spaces does NOT split into extra argv.
	check("a substituted path containing spaces stays a single argv element", eq(buildCommand("rec -q {out}", "{out}", "/my dir/a.wav"), ["rec", "-q", "/my dir/a.wav"]));

	check("runs of whitespace and leading/trailing space collapse", eq(buildCommand("  rec    {out}  ", "{out}", "x.wav"), ["rec", "x.wav"]));

	check("tabs and newlines count as token separators", eq(buildCommand("rec\t{out}\n-q", "{out}", "x"), ["rec", "x", "-q"]));

	check("multiple placeholders in one token are all replaced", eq(buildCommand("cp={out}:{out}", "{out}", "P"), ["cp=P:P"]));

	check("replacement path preserves dollar-ampersand literally", eq(buildCommand("rec {out}", "{out}", "/tmp/a$&b.wav"), ["rec", "/tmp/a$&b.wav"]));

	check("replacement path preserves double-dollar literally", eq(buildCommand("rec {out}", "{out}", "/tmp/a$$b.wav"), ["rec", "/tmp/a$$b.wav"]));

	check("a template with no placeholder passes through unchanged", eq(buildCommand("rec -q", "{out}", "x"), ["rec", "-q"]));

	check("an empty template yields no argv", eq(buildCommand("", "{out}", "x"), []));

	check("a whitespace-only template yields no argv", eq(buildCommand("   ", "{out}", "x"), []));

	// Two separate placeholder tokens, each keeping its space-bearing path intact.
	check("each placeholder token is substituted and keeps its spaces", eq(buildCommand("ff -i {in} -o {in}", "{in}", "a b.wav"), ["ff", "-i", "a b.wav", "-o", "a b.wav"]));

	check("the placeholder matches only its literal substring within a token", eq(buildCommand("rec {out}x", "{out}", "P"), ["rec", "Px"]));

	console.error(`\nsmoke-voice-audio: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
