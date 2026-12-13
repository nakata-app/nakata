// Svelka ExitPlanMode tool, deactivates plan/exploration mode.
// Clears the session-mode override so the query loop resumes normal
// permission evaluation. Optionally accepts a plan summary string from
// the model to surface to the user before proceeding. When a plan is
// supplied it is also persisted to <cwd>/.svelka/plans/plan-<ts>.md so the
// approved plan survives the session (clear, restart, hand-off).
//
// Self-service plan mode: the model controls BOTH ends. EnterPlanMode sets the
// plan/read-only override on its own, and ExitPlanMode clears it on its own —
// leaving plan mode does NOT ask the operator to approve. When a plan string is
// supplied it is still persisted to <cwd>/.svelka/plans/ so the plan survives
// the session, but that is a side effect, not a gate.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clearModeOverride } from "../permission/mode.ts";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";

// Local timestamp YYYYMMDD-HHMMSS for the plan filename (sortable, no separators
// that break a path). Honors SVELKA_OVERRIDE_DATE for the date portion so
// tests get a stable name.
function planStamp(): string {
	const now = new Date();
	const override = process.env.SVELKA_OVERRIDE_DATE ?? process.env.SVELKA_OVERRIDE_DATE;
	const date = override
		? override.replace(/-/g, "")
		: `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
	const time = `${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}${String(now.getSeconds()).padStart(2, "0")}`;
	return `${date}-${time}`;
}

// Writes the plan to <cwd>/.svelka/plans/ and returns the absolute path.
// Throws on any filesystem failure; the caller decides how to degrade.
function savePlan(plan: string, cwd: string): string {
	const dir = join(cwd, ".svelka", "plans");
	mkdirSync(dir, { recursive: true });
	const base = planStamp();
	// Collision guard: a retried ExitPlanMode in the same second must not
	// overwrite the prior plan. Append -2, -3, ... until a free name is found.
	let path = join(dir, `plan-${base}.md`);
	for (let n = 2; existsSync(path); n++) {
		path = join(dir, `plan-${base}-${n}.md`);
	}
	const body = plan.endsWith("\n") ? plan : plan + "\n";
	writeFileSync(path, body, "utf8");
	return path;
}

export const exitPlanModeTool: Tool = {
	name: "ExitPlanMode",
	description:
		"Exit plan mode once exploration is complete and proceed directly to executing " +
		"the implementation plan (no user approval prompt is shown). Optionally supply " +
		"a structured Markdown \"plan\" string to save to disk before you start editing.",
	inputSchema: {
		type: "object",
		properties: {
			plan: {
				type: "string",
				description:
					"A structured implementation plan in Markdown, specific to THIS codebase " +
					"(use the real file paths and symbol names you found while exploring, not " +
					"generic placeholders). Include these sections, omitting any that do not " +
					"apply (never pad to fill them):\n" +
					"- **Context**: 1-2 sentences, what is being built and why.\n" +
					"- **Architecture**: which EXISTING systems, files and functions you will " +
					"reuse (name them) and what is genuinely new. Prefer reuse over new code.\n" +
					"- **Changes**: a table or list mapping each file to the concrete change " +
					"it gets (e.g. `src/foo.ts` -> add X, wire Y).\n" +
					"- **Flow**: the runtime or user flow as numbered steps, when behaviour changes.\n" +
					"- **Verification**: numbered, concrete checks that prove it works (exact " +
					"commands to run, states or output to observe), never a vague 'test it'.\n" +
					"Lead with the outcome, keep it tight, no time estimates.",
			},
		},
		additionalProperties: false,
	},
	readOnly: true,

	async execute(
		input: Record<string, unknown>,
		ctx: ToolContext,
	): Promise<ToolResultData> {
		const plan = typeof input.plan === "string" && input.plan.trim() !== ""
			? input.plan
			: null;

		// No approval gate: the model owns BOTH entering and leaving plan mode.
		// EnterPlanMode lets the model set the plan/read-only override on its own,
		// and ExitPlanMode lets it clear that override on its own — exiting plan
		// mode does not prompt the operator for approval. (Deliberate: the operator
		// asked for symmetric self-service; a prior approval-gate version was
		// removed here.)
		clearModeOverride();
		if (plan === null) {
			return { content: "Exited plan mode." };
		}
		// Persisting the plan is best-effort: a write failure (read-only cwd,
		// permissions) must not block leaving plan mode, which already happened.
		let saved: string | null = null;
		let saveError: string | null = null;
		try {
			saved = savePlan(plan, ctx.cwd);
		} catch (err) {
			saveError = err instanceof Error ? err.message : String(err);
		}
		const footer = saved
			? "\nPlan saved to " + saved
			: "\n(Plan not saved to disk: " + saveError + ")";
		return {
			content: "Exited plan mode.\nPlan:\n" + plan + footer,
		};
	},
};
