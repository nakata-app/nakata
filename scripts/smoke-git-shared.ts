#!/usr/bin/env bun
// Smoke test for the PURE helpers in src/commands/builtin/git-shared.ts:
// colorizeDiff() (theme-aware unified-diff line classifier) and clip()
// (line-count truncation). runSafe()/ghGuard() spawn real git/gh and are out of
// scope. 0 coverage before this.
//
// colorizeDiff's load-bearing logic is the per-line CLASSIFICATION and its
// ORDERING: "+++ " must be matched as a file header BEFORE the generic "+"
// (added) branch, and "--- " before the generic "-" (deleted) branch, else a
// new-file header would be miscoloured as an added line. The actual colour bytes
// come from colorToAnsi, whose output depends on chalk's detected colour level
// (0 with no TTY). To stay robust across colour levels, every expected value is
// built from the SAME colorToAnsi call with the SAME theme, so source and test
// agree regardless of level; only the dim (\x1b[2m) and reset (\x1b[0m) literals,
// which colorizeDiff hardcodes, are asserted directly. NO_COLOR is saved and
// restored around the coloured cases. Pure ASCII.
//
// Pins: NO_COLOR returns the raw text; diff/index lines and the ---/+++ file
// headers get the dim prefix; @@ hunk headers and plain +/- lines get a colour
// (no dim) and a reset; context and blank lines are untouched; every classified
// line ends with reset; clip leaves <= maxLines untouched and otherwise keeps
// the first maxLines and appends a "(clipped, N lines total)" footer.

import { clip, colorizeDiff } from "../src/commands/builtin/git-shared.ts";
import { colorToAnsi, type Theme } from "../src/tui2/shared/theme.ts";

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

// A controlled theme exposing only the keys colorizeDiff reads.
const t = { toolOk: "#00ff00", toolError: "#ff0000", header: "#0000ff", system: "#888888" } as unknown as Theme;
const RESET = "\x1b[0m";
// Mirror colorizeDiff's own helpers so expectations track the live colour level.
type ThemeColorKey = Exclude<keyof Theme, "name" | "presentation" | "markdown">;
const fg = (k: ThemeColorKey): string => colorToAnsi(t[k] ?? "") || "";
const dim = (k: ThemeColorKey): string => `\x1b[2m${fg(k)}`;

function lineOf(raw: string): string {
	const savedNC = process.env.NO_COLOR;
	delete process.env.NO_COLOR;
	try {
		return colorizeDiff(raw, t);
	} finally {
		if (savedNC === undefined) delete process.env.NO_COLOR;
		else process.env.NO_COLOR = savedNC;
	}
}

function main(): void {
	// ── NO_COLOR short-circuits to raw text ──────────────────────────────────
	{
		const savedNC = process.env.NO_COLOR;
		process.env.NO_COLOR = "1";
		try {
			check("NO_COLOR returns the raw diff unchanged", colorizeDiff("+a\n-b", t) === "+a\n-b");
		} finally {
			if (savedNC === undefined) delete process.env.NO_COLOR;
			else process.env.NO_COLOR = savedNC;
		}
	}

	// ── classification + ordering ────────────────────────────────────────────
	check("a 'diff --git' line gets the dim meta style", lineOf("diff --git a/x b/x") === `${dim("system")}diff --git a/x b/x${RESET}`);
	check("an 'index' line gets the dim meta style", lineOf("index 111..222 100644") === `${dim("system")}index 111..222 100644${RESET}`);
	check("a '--- a/' header is the dim fileA style, NOT a deleted line", lineOf("--- a/x") === `${dim("toolError")}--- a/x${RESET}`);
	check("a '+++ b/' header is the dim fileB style, NOT an added line", lineOf("+++ b/x") === `${dim("toolOk")}+++ b/x${RESET}`);
	check("an '@@ .. @@' hunk header gets the header colour (no dim)", lineOf("@@ -1 +1 @@") === `${fg("header")}@@ -1 +1 @@${RESET}`);
	check("a plain '+' line is an added line (no dim)", lineOf("+added") === `${fg("toolOk")}+added${RESET}`);
	check("a plain '-' line is a deleted line (no dim)", lineOf("-removed") === `${fg("toolError")}-removed${RESET}`);
	check("a context line (leading space) is untouched", lineOf(" context") === " context");
	check("a blank line is untouched", lineOf("") === "");

	// Ordering is observable even at colour level 0: dim branches add \x1b[2m.
	check("'+++' takes the dim file-header branch, not the plain added branch", lineOf("+++ b/x").startsWith("\x1b[2m") && !lineOf("+added").startsWith("\x1b[2m"));
	check("'---' takes the dim file-header branch, not the plain deleted branch", lineOf("--- a/x").startsWith("\x1b[2m") && !lineOf("-removed").startsWith("\x1b[2m"));

	// ── clip ─────────────────────────────────────────────────────────────────
	check("clip leaves fewer-than-max lines untouched", clip("a\nb", 5) === "a\nb");
	check("clip leaves exactly-max lines untouched", clip("a\nb\nc", 3) === "a\nb\nc");
	check("clip keeps the first maxLines and appends a footer", clip("a\nb\nc\nd", 2) === "a\nb\n\n(clipped, 4 lines total)");
	check("clip with maxLines 0 drops all lines and reports the total", clip("solo", 0) === "\n\n(clipped, 1 lines total)");
	check("clip of an empty string is unchanged", clip("", 3) === "");

	console.error(`\nsmoke-git-shared: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
