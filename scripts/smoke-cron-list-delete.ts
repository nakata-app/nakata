#!/usr/bin/env bun

// Smoke test: CronList + CronDelete, the read/remove counterparts to CronCreate.
//
// os.homedir() in bun is fixed at process start (it ignores a runtime
// process.env.HOME), so a temp-HOME sandbox is not possible here. Instead the
// test is LABEL-SCOPED: it asserts the presence/absence of its own unique label
// against the real ~/Library/LaunchAgents, never "the dir is empty", so other
// jobs on the machine do not affect it. A finally block unloads + deletes the
// test plists so nothing leaks. The launchd round-trip is macOS-only; the
// validation/not-found edges run everywhere.

import { spawnSync } from "node:child_process";
import { existsSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { cronCreateTool } from "../src/tools/cron-create.ts";
import { cronDeleteTool } from "../src/tools/cron-delete.ts";
import { cronListTool } from "../src/tools/cron-list.ts";
import type { ToolContext } from "../src/tools/types.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
}

const L1 = "nakata-smoke-cld-1";
const L2 = "nakata-smoke-cld-2";

function ctx(): ToolContext {
	return { cwd: "/tmp", env: {}, readFileState: new Map() };
}
const text = (r: { content?: string; isError?: boolean }) => ({ c: r.content ?? "", err: Boolean(r.isError) });
async function list(): Promise<string> {
	return text(await cronListTool.execute({}, ctx())).c;
}
function plistPath(label: string): string {
	return join(homedir(), "Library", "LaunchAgents", `com.nakata.cron.${label}.plist`);
}
function hardCleanup(label: string): void {
	const p = plistPath(label);
	spawnSync("launchctl", ["unload", p], { encoding: "utf8" });
	try { if (existsSync(p)) unlinkSync(p); } catch { /* ignore */ }
}

async function main(): Promise<void> {
	const isDarwin = process.platform === "darwin";

	// ── CronDelete validation edges (home-independent) ────────────────────────
	check("CronDelete missing label errors", text(await cronDeleteTool.execute({}, ctx())).err);
	check("CronDelete blank label errors", text(await cronDeleteTool.execute({ label: "   " }, ctx())).err);
	check("CronDelete spaced label errors", text(await cronDeleteTool.execute({ label: "a b" }, ctx())).err);
	{
		const r = text(await cronDeleteTool.execute({ label: "nakata-smoke-never-created-zzz" }, ctx()));
		check("CronDelete unknown label → not-found error", r.err && /no Nakata cron job|No crontab line|No crontab to/i.test(r.c));
	}
	// CronList is always callable and returns text without erroring.
	check("CronList returns content without error", !text(await cronListTool.execute({}, ctx())).err);

	if (isDarwin) {
		// Clean any prior leak of our test labels first.
		hardCleanup(L1); hardCleanup(L2);

		// ── our label is absent before we create it ─────────────────────────────
		check("CronList: test label absent before create", !(await list()).includes(L1));

		// ── create under the real launchd ───────────────────────────────────────
		const created = text(await cronCreateTool.execute(
			{ label: L1, cron_expr: "0 9 * * *", prompt: "the smoke list prompt" },
			ctx(),
		));
		check("CronCreate wrote the job (no validation error)", !/label is required|cron_expr must be|prompt is required/.test(created.c));

		// ── list shows it: label, schedule, prompt ──────────────────────────────
		{
			const c = await list();
			check("CronList shows the created label", c.includes(L1));
			check("CronList shows the parsed schedule (09:00)", c.includes("09:00"));
			check("CronList shows the prompt", c.includes("the smoke list prompt"));
		}

		// ── delete it by short label ─────────────────────────────────────────────
		{
			const r = text(await cronDeleteTool.execute({ label: L1 }, ctx()));
			check("CronDelete removes the job", !r.err && r.c.includes(`Removed cron job "${L1}"`));
			check("CronList: label gone after delete", !(await list()).includes(L1));
		}

		// ── delete tolerates the full com.svelka.cron. prefix ────────────────────
		{
			await cronCreateTool.execute({ label: L2, cron_expr: "30 7 * * *", prompt: "p2" }, ctx());
			const r = text(await cronDeleteTool.execute({ label: `com.nakata.cron.${L2}` }, ctx()));
			check("CronDelete accepts the prefixed label", !r.err && r.c.includes(`Removed cron job "${L2}"`));
			check("CronList: prefixed-deleted label gone", !(await list()).includes(L2));
		}

		// ── deleting the now-gone job → not-found ────────────────────────────────
		{
			const r = text(await cronDeleteTool.execute({ label: L1 }, ctx()));
			check("CronDelete already-removed → not-found error", r.err && /no Nakata cron job/i.test(r.c));
		}
	}

	console.error(`\nsmoke-cron-list-delete: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main().finally(() => {
	if (process.platform === "darwin") { hardCleanup(L1); hardCleanup(L2); }
});
