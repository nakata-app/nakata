#!/usr/bin/env bun
// Smoke test: the Skill TOOL's own logic (input validation + ctx.loadSkill
// delegation), distinct from smoke-skills.ts which covers the loader/registry.
// Deterministic: ctx.loadSkill is a local mock.

import { skillTool } from "../src/tools/skill.ts";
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

function baseCtx(): ToolContext {
	return { cwd: "/tmp", env: {}, readFileState: new Map() };
}

async function main(): Promise<void> {
	check("empty skill name errors", Boolean((await skillTool.execute({ skill: "" }, baseCtx())).isError));
	check("whitespace skill name errors", Boolean((await skillTool.execute({ skill: "   " }, baseCtx())).isError));

	// loader not wired
	{
		const r = await skillTool.execute({ skill: "conventional-commit" }, baseCtx());
		check("refuses when loadSkill is not wired", Boolean(r.isError) && r.content.includes("not wired"));
	}

	// delegates to ctx.loadSkill
	{
		let captured: { name?: string; args?: string } = {};
		const ctx: ToolContext = {
			...baseCtx(),
			loadSkill: async (name: string, args?: string) => {
				captured = { name, args };
				return { content: `SKILL_BODY(${name})` };
			},
		};
		const r = await skillTool.execute({ skill: "conventional-commit", args: "  scope=x  " }, ctx);
		check("delegates and returns the skill body", !r.isError && r.content === "SKILL_BODY(conventional-commit)");
		check("forwards the skill name", captured.name === "conventional-commit");
		check("trims and forwards args", captured.args === "scope=x");
	}

	// propagates a loader error (unknown skill)
	{
		const ctx: ToolContext = { ...baseCtx(), loadSkill: async () => ({ content: "unknown skill", isError: true }) };
		const r = await skillTool.execute({ skill: "nope" }, ctx);
		check("propagates a loader error", Boolean(r.isError) && r.content === "unknown skill");
	}

	console.error(`\nsmoke-skill-tool: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
