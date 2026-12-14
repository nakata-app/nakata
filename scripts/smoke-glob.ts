#!/usr/bin/env bun
// Smoke test: the Glob tool. A core tool that previously had ZERO coverage.
// Locks in the hidden-file (dot-prefixed) inclusion contract: on the real
// runtime (Bun) it works because Bun's node:path.matchesGlob is dot-INCLUSIVE.
// Node's matchesGlob is dot-EXCLUSIVE (verified 2026-06-16), so this test also
// guards against a silent behavior divergence if the matcher is ever swapped.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { extractGlobBaseDirectory, globTool } from "../src/tools/glob.ts";
import type { ToolContext } from "../src/tools/types.ts";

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

function ctxFor(cwd: string): ToolContext {
	return { cwd, env: {}, readFileState: new Map() };
}

async function run(cwd: string, pattern: string): Promise<string> {
	const r = await globTool.execute({ pattern }, ctxFor(cwd));
	return typeof r.content === "string" ? r.content : "";
}

// extractGlobBaseDirectory splits a pattern into the static search root and the
// glob-relative remainder, so the walker starts at the deepest non-glob dir
// instead of crawling the whole tree. It is pure and was entirely uncovered; a
// regression here would silently widen (slow) or misplace (wrong results) every
// glob search. Probe-verified exact splits.
function globBaseDirTests(): void {
	const J = (x: unknown): string => JSON.stringify(x);
	const eq = (p: string, base: string, rel: string): boolean => J(extractGlobBaseDirectory(p)) === J({ baseDir: base, relativePattern: rel });
	check("glob base: static dir before the first glob segment", eq("src/**/*.ts", "src", "**/*.ts"));
	check("glob base: absolute static prefix", eq("/abs/path/*.js", "/abs/path", "*.js"));
	check("glob base: a leading glob has an empty base dir", eq("*.ts", "", "*.ts"));
	check("glob base: a glob right after root keeps base '/'", eq("/*.ts", "/", "*.ts"));
	check("glob base: a deeper static prefix", eq("a/b/**/c", "a/b", "**/c"));
	// No glob char at all: treat as a literal path (dirname/basename).
	check("glob base: literal relative path -> dirname '.'", eq("nodir.txt", ".", "nodir.txt"));
	check("glob base: literal absolute path -> dirname", eq("/a/b/c.txt", "/a/b", "c.txt"));
	// The split is at the last separator BEFORE the first glob char, not the last
	// separator in the whole pattern: baseDir must never contain a glob char (the
	// walker chdir's into it). Here '*' sits in the SECOND segment with separators
	// on both sides; a regression splitting at the trailing '/' would yield the
	// broken baseDir "src/a*b".
	check("glob base: a mid-segment glob keeps baseDir glob-free (splits before the glob)", eq("src/a*b/c.ts", "src", "a*b/c.ts"));
	// The glob-char class is /[*?[{]/, but only '*' was exercised. A brace or a
	// bracket pattern must be recognized as a glob (empty base, whole pattern as
	// remainder), not mistaken for a literal path whose dirname is "{a,b}" / "[abc]".
	check("glob base: a brace-expansion glob is recognized (not a literal dir)", eq("{a,b}/c.ts", "", "{a,b}/c.ts"));
	check("glob base: a character-class glob is recognized (not a literal dir)", eq("[abc]/y.ts", "", "[abc]/y.ts"));
}

// The .gitignore subsystem (buildLineMatcher/loadGitignore/gitIgnored) is OFF by
// default (SVELKA_GLOB_NO_IGNORE=true) and had ZERO coverage. It encodes real
// gitignore semantics that diverge per pattern shape: a /-anchored pattern only
// matches at the gitignore's root, while a bare or dir-only pattern matches at
// any depth. A regression that mixed these up would silently include or exclude
// the wrong files. Probe-verified end-to-end through the tool.
async function gitignoreTests(): Promise<void> {
	const savedSv = process.env.SVELKA_GLOB_NO_IGNORE;
	const root = mkdtempSync(join(tmpdir(), "svelka-glob-gi-"));
	const mk = (rel: string): void => {
		const f = join(root, rel);
		mkdirSync(dirname(f), { recursive: true });
		writeFileSync(f, "x");
	};
	try {
		mk("keep.ts");
		mk("app.log");
		mk("build/out.ts"); // excluded by anchored /build
		mk("src/build/deep.ts"); // NOT excluded: /build is root-anchored
		mk("vendor/lib.ts"); // excluded by bare vendor/ (root)
		mk("src/vendor/lib2.ts"); // excluded by bare vendor/ (any depth)
		writeFileSync(join(root, ".gitignore"), "# a comment\n*.log\n/build\nvendor/\n");

		// Default (no-ignore ON): the .gitignore is not consulted at all.
		process.env.SVELKA_GLOB_NO_IGNORE = "true";
		let out = await run(root, "**/*.log");
		check("gitignore off by default: an ignored *.log is still found", out.includes("app.log"));

		// Filtering ON.
		process.env.SVELKA_GLOB_NO_IGNORE = "false";
		out = await run(root, "**/*.log");
		check("gitignore on: a bare *.log pattern excludes the match", !out.includes("app.log"));

		out = await run(root, "**/*.ts");
		check("gitignore on: an un-ignored file is still found", out.includes("keep.ts"));
		check("gitignore on: an anchored /build excludes the ROOT build dir", !out.includes("build/out.ts"));
		check("gitignore on: an anchored /build does NOT exclude a nested src/build", out.includes("src/build/deep.ts"));
		check("gitignore on: a bare vendor/ excludes the dir at root", !out.includes("vendor/lib.ts"));
		check("gitignore on: a bare vendor/ excludes the dir at any depth", !out.includes("src/vendor/lib2.ts"));
	} finally {
		if (savedSv === undefined) delete process.env.SVELKA_GLOB_NO_IGNORE;
		else process.env.SVELKA_GLOB_NO_IGNORE = savedSv;
		rmSync(root, { recursive: true, force: true });
	}
}

async function main(): Promise<void> {
	globBaseDirTests();
	await gitignoreTests();
	const root = mkdtempSync(join(tmpdir(), "svelka-glob-"));
	const savedHidden = process.env.SVELKA_GLOB_HIDDEN;
	try {
		writeFileSync(join(root, "a.ts"), "x");
		writeFileSync(join(root, ".hidden.ts"), "x");
		mkdirSync(join(root, ".config"));
		writeFileSync(join(root, ".config", "app.ts"), "x");
		mkdirSync(join(root, "sub"));
		writeFileSync(join(root, "sub", "b.ts"), "x");
		writeFileSync(join(root, ".env"), "x");

		// ── default (hidden=true): hidden files + hidden-dir contents are matched ──
		delete process.env.SVELKA_GLOB_HIDDEN;
		let out = await run(root, "**/*.ts");
		check("default **/*.ts finds the normal file", out.includes("a.ts"));
		check("default **/*.ts finds the nested normal file", out.includes("b.ts"));
		check("default **/*.ts finds a hidden file (.hidden.ts)", out.includes(".hidden.ts"));
		check(
			"default **/*.ts finds a file inside a hidden dir (.config/app.ts)",
			out.includes(".config/app.ts"),
		);

		out = await run(root, "*.ts");
		check("default root *.ts finds the normal file", out.includes("a.ts"));
		check("default root *.ts finds a hidden file", out.includes(".hidden.ts"));

		out = await run(root, "**/*");
		check("default **/* finds the hidden .env file", out.includes(".env"));

		// ── hidden disabled: dot-entries are pruned at walk time ──────────────────
		process.env.SVELKA_GLOB_HIDDEN = "false";
		out = await run(root, "**/*.ts");
		check("hidden=false still finds the normal file", out.includes("a.ts"));
		check("hidden=false EXCLUDES a hidden file", !out.includes(".hidden.ts"));
		check("hidden=false EXCLUDES a hidden-dir file", !out.includes(".config/app.ts"));

		// ── a pattern that matches nothing ────────────────────────────────────────
		delete process.env.SVELKA_GLOB_HIDDEN;
		out = await run(root, "**/*.nope");
		check("a non-matching pattern returns no files", out.includes("No files found"));
	} finally {
		if (savedHidden === undefined) {
			delete process.env.SVELKA_GLOB_HIDDEN;
		} else {
			process.env.SVELKA_GLOB_HIDDEN = savedHidden;
		}
		rmSync(root, { recursive: true, force: true });
	}
	console.error(`\nsmoke-glob: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
