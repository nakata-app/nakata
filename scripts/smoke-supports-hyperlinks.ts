#!/usr/bin/env bun
// Smoke test for src/ink/supports-hyperlinks.ts: OSC 8 hyperlink capability
// detection. supportsHyperlinks(options) is built for testing, both inputs are
// injectable (options.stdoutSupported bypasses the supports-hyperlinks lib,
// options.env replaces process.env), so the whole decision tree is hermetic
// (no real TTY, no env mutation). Pure ASCII.
//
// Pins: FORCE_HYPERLINK overrides everything; stdoutSupported:true short-circuits
// when FORCE is unset; TERM_PROGRAM / LC_TERMINAL allowlist; TERM kitty/wezterm/
// ghostty; COLORTERM truecolor/24bit; empty env is false.
// ADDITIONAL_HYPERLINK_TERMINALS is pinned as a drift guard.

import {
	ADDITIONAL_HYPERLINK_TERMINALS,
	supportsHyperlinks,
} from "../src/termio/supports-hyperlinks.ts";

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
	// ── FORCE_HYPERLINK overrides ────────────────────────────────────────────
	check(
		"FORCE_HYPERLINK=0 forces false even when stdoutSupported:true",
		supportsHyperlinks({
			stdoutSupported: true,
			env: { FORCE_HYPERLINK: "0" },
		}) === false,
	);
	check(
		"FORCE_HYPERLINK=1 forces true even when stdout unsupported + empty env",
		supportsHyperlinks({
			stdoutSupported: false,
			env: { FORCE_HYPERLINK: "1" },
		}) === true,
	);

	// ── stdoutSupported short-circuits before other env inspection ───────────
	check(
		"stdoutSupported:true returns true and ignores empty env",
		supportsHyperlinks({ stdoutSupported: true, env: {} }) === true,
	);
	check(
		"stdoutSupported:true wins even with a hostile TERM env",
		supportsHyperlinks({
			stdoutSupported: true,
			env: { TERM_PROGRAM: "dumb", TERM: "vt100" },
		}) === true,
	);

	// ── TERM_PROGRAM allowlist (stdout unsupported) ──────────────────────────
	for (const tp of ADDITIONAL_HYPERLINK_TERMINALS) {
		check(
			`TERM_PROGRAM=${tp} (allowlisted) -> true`,
			supportsHyperlinks({
				stdoutSupported: false,
				env: { TERM_PROGRAM: tp },
			}) === true,
		);
	}
	check(
		"TERM_PROGRAM=dumb (not allowlisted) -> false",
		supportsHyperlinks({
			stdoutSupported: false,
			env: { TERM_PROGRAM: "dumb" },
		}) === false,
	);

	// ── LC_TERMINAL covers the tmux case (TERM_PROGRAM overwritten to tmux) ──
	check(
		"LC_TERMINAL=iTerm2 with TERM_PROGRAM=tmux -> true (tmux preserves LC_TERMINAL)",
		supportsHyperlinks({
			stdoutSupported: false,
			env: { TERM_PROGRAM: "tmux", LC_TERMINAL: "iTerm2" },
		}) === true,
	);
	check(
		"LC_TERMINAL not allowlisted -> false",
		supportsHyperlinks({
			stdoutSupported: false,
			env: { TERM_PROGRAM: "tmux", LC_TERMINAL: "nope" },
		}) === false,
	);

	// ── TERM substrings ──────────────────────────────────────────────────────
	check(
		"TERM=xterm-kitty -> true",
		supportsHyperlinks({
			stdoutSupported: false,
			env: { TERM: "xterm-kitty" },
		}) === true,
	);
	check(
		"TERM=wezterm -> true",
		supportsHyperlinks({
			stdoutSupported: false,
			env: { TERM: "wezterm" },
		}) === true,
	);
	check(
		"TERM=screen (no known substring) -> false",
		supportsHyperlinks({
			stdoutSupported: false,
			env: { TERM: "screen" },
		}) === false,
	);

	// ── COLORTERM truecolor fallback ─────────────────────────────────────────
	check(
		"COLORTERM=truecolor -> true",
		supportsHyperlinks({
			stdoutSupported: false,
			env: { COLORTERM: "truecolor" },
		}) === true,
	);
	check(
		"COLORTERM=24bit -> true",
		supportsHyperlinks({
			stdoutSupported: false,
			env: { COLORTERM: "24bit" },
		}) === true,
	);

	// ── nothing recognizable ─────────────────────────────────────────────────
	check(
		"empty env with stdout unsupported -> false",
		supportsHyperlinks({ stdoutSupported: false, env: {} }) === false,
	);

	// ── drift guard for the allowlist ────────────────────────────────────────
	check(
		"ADDITIONAL_HYPERLINK_TERMINALS matches the pinned allowlist",
		eq(ADDITIONAL_HYPERLINK_TERMINALS, [
			"ghostty",
			"Ghostty",
			"Hyper",
			"kitty",
			"alacritty",
			"Alacritty",
			"iTerm.app",
			"iTerm2",
			"Apple_Terminal",
			"WezTerm",
			"vscode",
			"WarpTerminal",
		]),
	);

	console.error(`\nsmoke-supports-hyperlinks: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
