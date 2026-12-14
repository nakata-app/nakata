#!/usr/bin/env bun
// Smoke test for src/utils/instruction-files.ts: the SVELKA.md/AGENTS.md discovery
// + rendering that feeds the system prompt's instruction section. Pure filesystem
// logic (no network/model). 0 coverage before this. Pins the contracts:
// getMemoryFiles lists user scope (~/.svelka) FIRST then project scope walked
// root-first up to cwd (deeper = later = override), SVELKA.md before AGENTS.md
// within a directory, only existing files, deduped by path with the first (user)
// tag winning; getInstructionSection skips empty + oversized (>1MB) files, wraps
// each in a "Contents of <path> (<type>):" block joined by "---" under the header.
//
// Note: Bun's os.homedir() ignores a runtime $HOME change, so the user scope
// cannot be relocated to a temp dir. We therefore drive project scope through a
// temp tree and verify the user-scope contracts read-only against the real
// ~/.svelka (never writing to it, since it holds the operator's own SVELKA.md).

import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	applyInstructionBudget,
	DEFAULT_INSTRUCTION_BUDGET_CHARS,
	filterInjectedMemoryFiles,
	getInstructionSection,
	getMemoryFiles,
	resolveInstructionBudgetChars,
} from "../src/utils/instruction-files.ts";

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

async function main(): Promise<void> {
	// ── project scope: root-first order, only-existing, 'project' ────────────────
	{
		const projRoot = mkdtempSync(join(tmpdir(), "svk-proj-"));
		const deep = join(projRoot, "a", "b");
		mkdirSync(deep, { recursive: true });
		writeFileSync(join(projRoot, "AGENTS.md"), "root-agents");
		writeFileSync(join(deep, "AGENTS.md"), "deep-agents");
		// SVELKA.md is intentionally NOT discovered (project parity: only
		// AGENTS.md/CLAUDE.md). A stray SVELKA.md must not appear.
		writeFileSync(join(projRoot, "SVELKA.md"), "root-svelka");
		// An AGENTS.md that does NOT exist must not appear (only-existing guard).

		const files = await getMemoryFiles(deep);
		const mine = files.filter((f) => f.path.startsWith(projRoot));
		check("project scope discovers exactly the 2 existing files", mine.length === 2);
		check(
			"order is root-first, deep cwd last",
			mine[0]?.path === join(projRoot, "AGENTS.md") &&
				mine[1]?.path === join(deep, "AGENTS.md"),
		);
		check("SVELKA.md is NOT discovered (project parity)", !mine.some((f) => f.path.endsWith("SVELKA.md")));
		check("all project-scope files are tagged 'project'", mine.every((f) => f.type === "project"));

		// user-before-project contract: every 'user' entry precedes every 'project' one.
		const lastUser = files.reduce((acc, f, i) => (f.type === "user" ? i : acc), -1);
		const firstProject = files.findIndex((f) => f.type === "project");
		check(
			"user scope is listed before project scope",
			lastUser === -1 || firstProject === -1 || lastUser < firstProject,
		);
	}

	// ── CLAUDE.md compat + realpath dedup (agent-CLI projects) ─────────────────
	{
		const projRoot = mkdtempSync(join(tmpdir(), "svk-claude-"));
		writeFileSync(join(projRoot, "CLAUDE.md"), "claude-conventions");
		const mine = (await getMemoryFiles(projRoot)).filter((f) => f.path.startsWith(projRoot));
		check("CLAUDE.md is discovered as a project instruction file", mine.some((f) => f.path === join(projRoot, "CLAUDE.md")));

		// Common case: CLAUDE.md is a symlink to AGENTS.md. Must load ONCE, not twice.
		const sym = mkdtempSync(join(tmpdir(), "svk-sym-"));
		writeFileSync(join(sym, "AGENTS.md"), "shared-rules");
		symlinkSync(join(sym, "AGENTS.md"), join(sym, "CLAUDE.md"));
		const symFiles = (await getMemoryFiles(sym)).filter((f) => f.path.startsWith(sym));
		check("a CLAUDE.md symlinked to AGENTS.md is loaded once (realpath dedup)", symFiles.length === 1);
	}

	// ── dedup (read-only): user scope is disabled (project parity), so a file ────
	// reachable via two project paths (e.g. a symlinked CLAUDE.md→AGENTS.md) must
	// still collapse to ONE entry by realpath.
	{
		const sym = mkdtempSync(join(tmpdir(), "svk-dedup-"));
		writeFileSync(join(sym, "AGENTS.md"), "shared-rules");
		symlinkSync(join(sym, "AGENTS.md"), join(sym, "CLAUDE.md"));
		const files = await getMemoryFiles(sym);
		const hits = files.filter((f) => f.path.startsWith(sym));
		check("a doubly-reachable file appears exactly once (deduped)", hits.length === 1);
		check("the surviving dedup entry keeps the project tag", hits[0]?.type === "project");
	}

	// ── empty: nothing discovered under a file-less temp cwd ─────────────────────
	{
		const cwd = mkdtempSync(join(tmpdir(), "svk-ec-"));
		const files = await getMemoryFiles(cwd);
		check("no instruction files found under an empty temp cwd", files.every((f) => !f.path.startsWith(cwd)));
	}

	// ── getInstructionSection: empty input → "" ──────────────────────────────────
	check("getInstructionSection([]) is empty", getInstructionSection([]) === "");

	// ── getInstructionSection: renders header + block, skips empty/oversized ──────
	{
		const dir = mkdtempSync(join(tmpdir(), "svk-sec-"));
		const a = join(dir, "A.md");
		const b = join(dir, "B.md");
		const blank = join(dir, "blank.md");
		const big = join(dir, "big.md");
		writeFileSync(a, "  alpha  "); // leading/trailing ws must be trimmed
		writeFileSync(b, "beta");
		writeFileSync(blank, "   \n  "); // whitespace-only → trims to "" → skipped
		writeFileSync(big, "x".repeat(1_000_001)); // > MAX_MEMORY_FILE_BYTES → skipped
		const exact = join(dir, "exact.md");
		writeFileSync(exact, `${"y".repeat(999_999)}Z`); // EXACTLY 1MB → kept (guard is strict >)

		const out = getInstructionSection([
			{ path: a, type: "user" },
			{ path: b, type: "project" },
		]);
		check("section starts with the instructions header", out.startsWith("# Project & User Instructions"));
		check("content is trimmed (no surrounding whitespace leak)", out.includes("\n\nalpha") && !out.includes("alpha  "));
		check(
			"each file becomes a 'Contents of <path> (<type>):' block",
			out.includes(`Contents of ${a} (user):`) && out.includes(`Contents of ${b} (project):`),
		);
		check("multiple blocks are joined by the --- separator", out.includes("\n\n---\n\n"));
		// Render order follows INPUT order, which is the discovery/override order
		// (deeper/more-specific files come later and can override). A regression that
		// reorders blocks would silently invert that precedence in the prompt.
		check("blocks render in input order (override precedence preserved)", out.indexOf(`Contents of ${a} `) < out.indexOf(`Contents of ${b} `));

		check("a whitespace-only file yields no section", getInstructionSection([{ path: blank, type: "user" }]) === "");
		check("a >1MB file is skipped (oversize guard)", getInstructionSection([{ path: big, type: "user" }]) === "");
		// Strict-`>` boundary: a file of EXACTLY MAX_MEMORY_FILE_BYTES must be KEPT
		// (the above test only proves above-cap is skipped). A regression to `>=`
		// would drop a legitimate exactly-1MB instruction file.
		check("a file of exactly 1MB is kept (oversize guard is strict >, not >=)", getInstructionSection([{ path: exact, type: "user" }]).includes(`Contents of ${exact} (user):`));

		// Two DIFFERENT paths with identical content (a copy, not a symlink) collapse
		// to ONE block, so a project that copies AGENTS.md to CLAUDE.md doesn't double
		// the same rules into the prompt.
		const cpa = join(dir, "cpa.md");
		const cpb = join(dir, "cpb.md");
		writeFileSync(cpa, "same-content");
		writeFileSync(cpb, "same-content");
		const dedupOut = getInstructionSection([
			{ path: cpa, type: "project" },
			{ path: cpb, type: "project" },
		]);
		check("identical content across two paths renders one block (content dedup)", (dedupOut.match(/Contents of /g) ?? []).length === 1);

		// a missing path is swallowed by the try/catch, not thrown
		let threw = false;
		try {
			getInstructionSection([{ path: join(dir, "nope.md"), type: "user" }]);
		} catch {
			threw = true;
		}
		check("a missing file path is skipped, not thrown", !threw);
	}

	// ── filterInjectedMemoryFiles: identity ──────────────────────────────────────
	{
		const input = [{ path: "/x/SVELKA.md", type: "user" }];
		check("filterInjectedMemoryFiles returns its input unchanged", filterInjectedMemoryFiles(input) === input);
	}

	// ── instruction budget: cap bloat without dropping project rules ─────────────
	{
		check(
			"default instruction budget is 12k chars",
			DEFAULT_INSTRUCTION_BUDGET_CHARS === 12_000 &&
				resolveInstructionBudgetChars({}) === 12_000,
		);
		check(
			"SVELKA_INSTRUCTION_BUDGET=0 means unlimited",
			resolveInstructionBudgetChars({ SVELKA_INSTRUCTION_BUDGET: "0" }) === 0,
		);
		const dir = mkdtempSync(join(tmpdir(), "svk-bud-"));
		const user = join(dir, "user.md");
		const proj = join(dir, "proj.md");
		writeFileSync(user, "U".repeat(20_000));
		writeFileSync(proj, "PROJECT_RULE_SENTINEL");
		const out = getInstructionSection(
			[
				{ path: user, type: "user" },
				{ path: proj, type: "project" },
			],
			500,
		);
		check("budget keeps project content over giant user file", out.includes("PROJECT_RULE_SENTINEL"));
		check("budget marks truncation", out.includes("instruction budget") || out.includes("truncated"));
		check("budget keeps section under ~2x limit (header overhead)", out.length < 2_000);

		const ranked = applyInstructionBudget(
			[
				{ path: user, type: "user", content: "U".repeat(10_000), index: 0 },
				{ path: proj, type: "project", content: "P".repeat(100), index: 1 },
			],
			200,
		);
		check("applyInstructionBudget sets truncated=true when over", ranked.truncated);
		check("applyInstructionBudget prefers project block", ranked.kept.some((b) => b.type === "project"));
	}

	console.error(`\nsmoke-instruction-files: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
