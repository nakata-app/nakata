#!/usr/bin/env bun

// Smoke test: CronCreate tool, validation, cron expression checks, plist/crontab
// generation. Hermetic except for filesystem writes to a temp dir.

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { cronCreateTool } from "../src/tools/cron-create.ts";
import type { ToolContext } from "../src/tools/types.ts";

const SMOKE_LABELS = ["nakata-smoke-cc-t", "nakata-smoke-cc-complex", "nakata-smoke-cc-bin"] as const;

function cleanupDarwinSmokePlists(): void {
	if (process.platform !== "darwin") return;
	for (const label of SMOKE_LABELS) {
		const agentLabel = `com.nakata.cron.${label}`;
		const plistPath = join(homedir(), "Library", "LaunchAgents", `${agentLabel}.plist`);
		spawnSync("launchctl", ["unload", plistPath], { encoding: "utf8" });
		for (const p of [
			plistPath,
			join(homedir(), ".nakata", `cron-${agentLabel}.log`),
			join(homedir(), ".nakata", `cron-${agentLabel}.err`),
		]) {
			try {
				if (existsSync(p)) unlinkSync(p);
			} catch {
				// ignore cleanup errors in tests
			}
		}
	}
}

// On Linux CronCreate appends a REAL user crontab line via `crontab -`. A smoke
// run would leave those entries on the host — the CI runner accumulated four
// "t" crons, which then broke schedule-badge.test.ts ("4 crons" vs the
// multi-item summary). Point child `crontab` calls at a temp-file shim so the
// suite stays hermetic; the shim mimics `crontab -l` / `crontab -`.
const CRONTAB_SHIM_DIR = mkdtempSync(join(tmpdir(), "nakata-crontab-shim-"));
const CRONTAB_SHIM_FILE = join(CRONTAB_SHIM_DIR, "fake-crontab.txt");
writeFileSync(CRONTAB_SHIM_FILE, "");
const CRONTAB_SHIM = join(CRONTAB_SHIM_DIR, "crontab");
writeFileSync(
	CRONTAB_SHIM,
	`#!/bin/sh
if [ "$1" = "-l" ]; then
  if [ -s "${CRONTAB_SHIM_FILE}" ]; then cat "${CRONTAB_SHIM_FILE}"; exit 0; fi
  echo "no crontab for $(id -un)" >&2
  exit 1
fi
if [ "$1" = "-" ]; then cat > "${CRONTAB_SHIM_FILE}"; exit 0; fi
exit 0
`,
);
chmodSync(CRONTAB_SHIM, 0o755);
if (process.platform !== "darwin") {
	process.env.PATH = `${CRONTAB_SHIM_DIR}:${process.env.PATH ?? ""}`;
}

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

const tmpDir = mkdtempSync(join(tmpdir(), "svelka-cron-test-"));

function makeCtx(env: Record<string, string> = {}): ToolContext {
	return { cwd: tmpDir, env, readFileState: new Map() };
}

async function call(
	input: Record<string, unknown>,
	env: Record<string, string> = {},
): Promise<{ c: string; err: boolean }> {
	const r = await cronCreateTool.execute(input, makeCtx(env));
	return { c: typeof r.content === "string" ? r.content : "", err: Boolean(r.isError) };
}

async function main(): Promise<number> {
	cleanupDarwinSmokePlists();
	// ── validation errors ──────────────────────────────────────────────────────

	check("missing label errors", (await call({ cron_expr: "0 8 * * *", prompt: "p" })).err);
	check("label with space errors", (await call({ label: "my label", cron_expr: "0 8 * * *", prompt: "p" })).err);
	check("missing cron_expr errors", (await call({ label: "test", prompt: "p" })).err);
	check("missing prompt errors", (await call({ label: "test", cron_expr: "0 8 * * *" })).err);
	check("empty prompt errors", (await call({ label: "test", cron_expr: "0 8 * * *", prompt: "" })).err);

	// ── cron expression validation ──────────────────────────────────────────────

	const validCronCases: [string, boolean][] = [
		["0 8 * * *", true],
		["*/15 * * * *", true],
		["0 9 * * 1", true],
		["30 14 1 1 *", true],
		["0 8 * * * *", false],   // 6 fields -> invalid
		["abc * * * *", false],   // non-numeric
		["", false],               // empty
		["0 8 *", false],          // too few fields
	];
	for (const [expr, valid] of validCronCases) {
		const r = await call({ label: SMOKE_LABELS[0], cron_expr: expr, prompt: "p" });
		if (valid) {
			// Valid cron should not produce a "cron_expr" error (may produce other
			// platform errors like launchd complex-expression error, that's fine)
			const cronError = r.err && r.c.includes("cron_expr must be a valid");
			check(`valid cron "${expr}" passes validation`, !cronError);
		} else {
			check(`invalid cron "${expr}" fails validation`, r.err && r.c.includes("cron_expr must be a valid"));
		}
	}

	// ── macOS launchd: oversized calendar expansion rejected gracefully ─────────

	// "*/1 0-11 1-15 * *" expands to >120 calendar slots; launchd path rejects it
	// gracefully without writing a plist. Stepped "*/15 * * * *" is now supported.
	if (process.platform === "darwin") {
		const r = await call({ label: SMOKE_LABELS[1], cron_expr: "*/1 0-11 1-15 * *", prompt: "p" });
		check(
			"oversized complex cron on macOS rejected with launchd explanation",
			r.err && r.c.includes("launchd"),
		);
	}

	// ── NAKATA_BIN + legacy SVELKA_BIN override ───────────────────────────────

	// We can't fully test plist creation without root/launchd, but we CAN test
	// that the tool accepts the new NAKATA_BIN value without rejecting it.
	// On macOS we'll get a launchctl error (since we're in a tmp dir), but NOT a
	// validation error.
	if (process.platform === "darwin") {
		const r = await call(
			{ label: SMOKE_LABELS[2], cron_expr: "0 8 * * *", prompt: "run tests" },
			{ NAKATA_BIN: "/usr/local/bin/nakata-custom", SVELKA_BIN: "/usr/local/bin/legacy-svelka" },
		);
		// Should not produce a validation error; may produce launchctl load issue
		const validationError =
			r.err &&
			(r.c.includes("label is required") ||
				r.c.includes("cron_expr must be") ||
				r.c.includes("prompt is required"));
		check("custom NAKATA_BIN accepted ahead of legacy SVELKA_BIN", !validationError);
	}

	console.error(`\nsmoke-cron-create: ${pass} passed, ${fail} failed`);
	return fail === 0 ? 0 : 1;
}

void (async () => {
	let code = 1;
	try {
		code = await main();
	} finally {
		cleanupDarwinSmokePlists();
		try {
			rmSync(tmpDir, { recursive: true, force: true });
			rmSync(CRONTAB_SHIM_DIR, { recursive: true, force: true });
		} catch {
			// ignore cleanup errors in tests
		}
	}
	process.exit(code);
})();
