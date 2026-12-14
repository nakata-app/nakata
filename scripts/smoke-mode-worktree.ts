#!/usr/bin/env bun
// Smoke test: EnterPlanMode/ExitPlanMode (session mode-override state machine) and
// the worktree tools' validation branches (missing arg, not-a-git-repo). The git
// worktree creation itself is side-effecting and skipped; only the hermetic
// validation/refusal paths are exercised. Deterministic.

import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearModeOverride, getModeOverride } from "../src/permission/mode.ts";
import { enterPlanModeTool } from "../src/tools/enter-plan-mode.ts";
import { enterWorktreeTool } from "../src/tools/enter-worktree.ts";
import { exitPlanModeTool } from "../src/tools/exit-plan-mode.ts";
import { exitWorktreeTool } from "../src/tools/exit-worktree.ts";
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

const ctx = (cwd: string): ToolContext => ({ cwd, env: {}, readFileState: new Map() });

async function main(): Promise<void> {
	const nonGit = mkdtempSync(join(tmpdir(), "svelka-nogit-"));
	try {
		clearModeOverride();

		// ── plan mode override state machine ─────────────────────────────────────
		{
			const r = await enterPlanModeTool.execute({}, ctx(nonGit));
			check("EnterPlanMode sets the mode override to 'plan'", getModeOverride() === "plan" && r.content.toLowerCase().includes("plan mode"));
		}
		{
			const r = await exitPlanModeTool.execute({}, ctx(nonGit));
			check("ExitPlanMode clears the override", getModeOverride() === null && r.content.includes("Exited plan mode"));
			check("ExitPlanMode without a plan does not echo a plan", !r.content.includes("Plan:"));
		}
		{
			await enterPlanModeTool.execute({}, ctx(nonGit));
			const r = await exitPlanModeTool.execute({ plan: "do the thing" }, ctx(nonGit));
			check("ExitPlanMode echoes a supplied plan", r.content.includes("Plan:") && r.content.includes("do the thing"));
			check("override is cleared after exit", getModeOverride() === null);

			// the supplied plan is persisted under <cwd>/.svelka/plans/
			const plansDir = join(nonGit, ".svelka", "plans");
			const files = readdirSync(plansDir).filter((f) => f.startsWith("plan-") && f.endsWith(".md"));
			check("ExitPlanMode writes a plan file", files.length >= 1);
			check("the result reports the saved path", r.content.includes("Plan saved to") && r.content.includes(plansDir));
			check("the plan file contains the plan body", readFileSync(join(plansDir, files[0]), "utf8").includes("do the thing"));

			// collision guard: a second plan in the same run must not overwrite the first
			await enterPlanModeTool.execute({}, ctx(nonGit));
			await exitPlanModeTool.execute({ plan: "second plan" }, ctx(nonGit));
			const after = readdirSync(plansDir).filter((f) => f.startsWith("plan-") && f.endsWith(".md"));
			check("a second plan is saved without overwriting the first", after.length >= 2);
		}

		// ── worktree validation (hermetic refusal paths) ──────────────────────────
		check("EnterWorktree without a branch errors", Boolean((await enterWorktreeTool.execute({}, ctx(nonGit))).isError));
		{
			const r = await enterWorktreeTool.execute({ branch: "feature/x" }, ctx(nonGit));
			check("EnterWorktree outside a git repo errors", Boolean(r.isError) && r.content.toLowerCase().includes("git"));
		}
		check("ExitWorktree without a path errors", Boolean((await exitWorktreeTool.execute({}, ctx(nonGit))).isError));
		{
			const r = await exitWorktreeTool.execute({ path: "some/wt" }, ctx(nonGit));
			check("ExitWorktree outside a git repo errors", Boolean(r.isError) && r.content.toLowerCase().includes("git"));
		}
	} finally {
		clearModeOverride();
		rmSync(nonGit, { recursive: true, force: true });
	}
	console.error(`\nsmoke-mode-worktree: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
