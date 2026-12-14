#!/usr/bin/env bun

// Smoke test: /loop --checkpoint parsing and related I/O logic.
// Hermetic: no TUI, no network, no model calls.
// Tests: parseLoopArgs (all cases), .svelka/ dir creation, checkpoint file I/O.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseInterval, parseLoopArgs } from "../src/commands/builtin/loop.ts";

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

function main(): void {
	// ── (a) parseInterval sanity (existing export, still works) ──────────────────
	check("parseInterval: 5m = 300000ms", parseInterval("5m") === 300_000);
	check("parseInterval: 30s = 30000ms", parseInterval("30s") === 30_000);
	check("parseInterval: unknown = null", parseInterval("xyz") === null);
	check("parseInterval: 0 = null (must be positive)", parseInterval("0") === null);

	// ── (b) parseLoopArgs: --checkpoint flag detection ────────────────────────

	// /loop --checkpoint 5m testleri calistir
	{
		const raw = "--checkpoint 5m testleri calistir";
		const args = raw.split(/\s+/);
		const r = parseLoopArgs(raw, args);
		check('--checkpoint 5m: checkpoint=true', r.checkpoint);
		check('--checkpoint 5m: intervalMs=300000', r.intervalMs === 300_000);
		check('--checkpoint 5m: prompt="testleri calistir"', r.prompt === "testleri calistir");
	}

	// /loop --checkpoint testleri calistir (self-paced)
	{
		const raw = "--checkpoint testleri calistir";
		const args = raw.split(/\s+/);
		const r = parseLoopArgs(raw, args);
		check('--checkpoint self-paced: checkpoint=true', r.checkpoint);
		check('--checkpoint self-paced: intervalMs=null', r.intervalMs === null);
		check('--checkpoint self-paced: prompt="testleri calistir"', r.prompt === "testleri calistir");
	}

	// ── (c) no --checkpoint: existing behavior unchanged ─────────────────────

	// /loop 5m testleri calistir
	{
		const raw = "5m testleri calistir";
		const args = raw.split(/\s+/);
		const r = parseLoopArgs(raw, args);
		check('no flag: checkpoint=false', !r.checkpoint);
		check('no flag: intervalMs=300000', r.intervalMs === 300_000);
		check('no flag: prompt="testleri calistir"', r.prompt === "testleri calistir");
	}

	// /loop testleri calistir (self-paced, no checkpoint)
	{
		const raw = "testleri calistir";
		const args = raw.split(/\s+/);
		const r = parseLoopArgs(raw, args);
		check('no flag self-paced: checkpoint=false', !r.checkpoint);
		check('no flag self-paced: intervalMs=null', r.intervalMs === null);
		check('no flag self-paced: prompt="testleri calistir"', r.prompt === "testleri calistir");
	}

	// ── (d) --checkpoint self-paced: intervalMs=null with interval word ──────

	// /loop --checkpoint foo bar (no valid interval -> self-paced)
	{
		const raw = "--checkpoint foo bar";
		const args = raw.split(/\s+/);
		const r = parseLoopArgs(raw, args);
		check('--checkpoint + non-interval first word: self-paced', r.intervalMs === null);
		check('--checkpoint + non-interval: prompt="foo bar"', r.prompt === "foo bar");
	}

	// ── (e) --checkpoint flag stripped from prompt ────────────────────────────

	// Prompt must NOT contain "--checkpoint"
	{
		const raw = "--checkpoint 5m foo bar";
		const args = raw.split(/\s+/);
		const r = parseLoopArgs(raw, args);
		check('--checkpoint not in prompt', !r.prompt.includes("--checkpoint"));
	}
	{
		const raw = "--checkpoint run tests";
		const args = raw.split(/\s+/);
		const r = parseLoopArgs(raw, args);
		check('--checkpoint self-paced: flag not in prompt', !r.prompt.includes("--checkpoint"));
		check('--checkpoint self-paced: prompt="run tests"', r.prompt === "run tests");
	}

	// ── (f) .svelka/ dir creation + checkpoint file I/O ─────────────────────

	const tmpDir = mkdtempSync(join(tmpdir(), "svelka-loop-cp-test-"));
	try {
		const svelkaDir = join(tmpDir, ".svelka");
		const cpFile = join(svelkaDir, "loop-checkpoint.md");

		// Before: dir does not exist
		check(".svelka/ does not exist yet", !existsSync(svelkaDir));

		// Create .svelka/ (mirrors what the model would do via Write tool)
		mkdirSync(svelkaDir, { recursive: true });
		check(".svelka/ created", existsSync(svelkaDir));

		// Write checkpoint file
		const content = "# Loop Checkpoint\n\nBulgu: testler gecti.\nSonraki: coverage artir.";
		writeFileSync(cpFile, content, "utf8");
		check("loop-checkpoint.md written", existsSync(cpFile));

		// Read it back
		const read = readFileSync(cpFile, "utf8");
		check("loop-checkpoint.md content matches", read === content);

		// Simulate @ mention expansion: file exists -> content non-empty
		check("checkpoint file non-empty for @ expansion", read.trim().length > 0);

		// Overwrite (next iteration)
		const updated = `${content}\n\nIterasyon 2: refactor tamamlandi.`;
		writeFileSync(cpFile, updated, "utf8");
		const read2 = readFileSync(cpFile, "utf8");
		check("checkpoint file overwritten on next iteration", read2 === updated);
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}

	console.error(`\nsmoke-loop-checkpoint: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
