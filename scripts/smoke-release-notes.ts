#!/usr/bin/env bun

// Smoke tests for src/commands/builtin/release-notes.ts
// Hermetic: temp git repos for the git-history path, empty dir for fallback.

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { releaseNotesCommand } from "../src/commands/builtin/release-notes.ts";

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

function fakeCtx(cwd: string) {
	return {
		cwd,
		sessionId: "12345678-1234-4234-8234-cafe00000099",
		sessionPath: join(cwd, "sess.jsonl"),
		model: "test",
		settings: {},
		toolNames: [] as string[],
		commands: [] as { name: string; description: string; type: "prompt" | "local" | "jsx" }[],
	};
}

function git(args: string[], cwd: string): void {
	spawnSync("git", args, { cwd, stdio: "ignore" });
}

// ── release-notes: in a git repo ─────────────────────────────────────────────

async function testWithGit(): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "svelka-rn-"));
	try {
		git(["init"], dir);
		git(["config", "user.email", "t@t.com"], dir);
		git(["config", "user.name", "T"], dir);
		for (let i = 1; i <= 5; i++) {
			writeFileSync(join(dir, `f${i}.txt`), `v${i}`);
			git(["add", "."], dir);
			git(["commit", "-m", `change ${i}`], dir);
		}

		const ctx = fakeCtx(dir);
		const r = await releaseNotesCommand.execute({ args: [], raw: "/release-notes" }, ctx);
		check("contains Nakata version header",    r.content.includes("Nakata"));
		check("not an error",                      !r.isError);
		check("shows Recent changes",              r.content.includes("Recent changes"));
		check("shows commit messages",             r.content.includes("change 5"));
		check("default 10: all 5 shown",           r.content.includes("change 1"));

		// With explicit N=2: limits to 2 commits
		const r2 = await releaseNotesCommand.execute({ args: ["2"], raw: "/release-notes 2" }, ctx);
		check("N=2: newest commit shown",          r2.content.includes("change 5"));
		check("N=2: oldest not shown",             !r2.content.includes("change 1"));

	} finally {
		rmSync(dir, { recursive: true });
	}
}

// ── release-notes: non-git dir (fallback) ─────────────────────────────────────

async function testFallback(): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "svelka-rn-ng-"));
	try {
		const ctx = fakeCtx(dir);
		const r = await releaseNotesCommand.execute({ args: [], raw: "/release-notes" }, ctx);
		check("fallback: not an error",            !r.isError);
		check("fallback: has Nakata header",       r.content.includes("Nakata"));
		check("fallback: mentions no git history", r.content.includes("No git history") || r.content.includes("no commits") || r.content.includes("No"));
	} finally {
		rmSync(dir, { recursive: true });
	}
}

// ── command metadata ──────────────────────────────────────────────────────────

check("name: release-notes",              releaseNotesCommand.name === "release-notes");
check("type: local",                      releaseNotesCommand.type === "local");
check("description non-empty",            releaseNotesCommand.description.length > 0);

await testWithGit();
await testFallback();

console.error(`\nsmoke-release-notes: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
