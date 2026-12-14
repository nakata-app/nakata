#!/usr/bin/env bun
// Smoke test: the Grep tool (core search tool, no prior unit coverage). Grep tries
// ripgrep then falls back to pure JS, so assertions are loose substring checks that
// hold for BOTH backends (matched token / filename present, "No matches" absence).

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grepTool } from "../src/tools/grep.ts";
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
async function run(cwd: string, input: Record<string, unknown>): Promise<{ c: string; err: boolean }> {
	const r = await grepTool.execute(input, ctxFor(cwd));
	return { c: typeof r.content === "string" ? r.content : "", err: Boolean(r.isError) };
}

async function main(): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), "svelka-grep-"));
	try {
		writeFileSync(join(root, "a.ts"), "const x = 1;\nFINDME_TOKEN here\n");
		writeFileSync(join(root, "b.ts"), "nothing interesting\n");
		mkdirSync(join(root, "sub"));
		writeFileSync(join(root, "sub", "c.md"), "FINDME_TOKEN in markdown\n");

		// ── error guards ───────────────────────────────────────────────────────
		check("Grep without a pattern errors", (await run(root, { path: root })).err);
		check("Grep with an unknown type errors", (await run(root, { pattern: "x", path: root, type: "zzznotatype" })).err);
		check("Grep on a missing path errors", (await run(root, { pattern: "x", path: join(root, "missing") })).err);

		// ── files_with_matches (default) ─────────────────────────────────────────
		{
			const { c, err } = await run(root, { pattern: "FINDME_TOKEN", path: root });
			check("Grep (default mode) lists a matching file", !err && c.includes("a.ts"));
		}
		// ── content mode returns the matching line ───────────────────────────────
		{
			const { c, err } = await run(root, { pattern: "FINDME_TOKEN", path: root, output_mode: "content" });
			check("Grep content mode returns the matched text", !err && c.includes("FINDME_TOKEN"));
		}
		// ── count mode ────────────────────────────────────────────────────────────
		{
			const { c, err } = await run(root, { pattern: "FINDME_TOKEN", path: root, output_mode: "count" });
			check("Grep count mode runs without error and references a match", !err && c.includes("a.ts"));
		}
		// ── no matches ──────────────────────────────────────────────────────────
		{
			const { c, err } = await run(root, { pattern: "ZZ_NONEXISTENT_QQ", path: root });
			check("Grep with no matches does not list any file", !err && !c.includes("a.ts") && !c.includes("c.md"));
		}
		// ── glob filter narrows the file set ──────────────────────────────────────
		{
			const { c, err } = await run(root, { pattern: "FINDME_TOKEN", path: root, glob: "*.md" });
			check("Grep glob '*.md' finds the markdown match", !err && c.includes("c.md"));
			check("Grep glob '*.md' excludes the .ts match", !c.includes("a.ts"));
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
	console.error(`\nsmoke-grep: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
