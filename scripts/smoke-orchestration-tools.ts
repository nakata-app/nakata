#!/usr/bin/env bun
// Smoke test: the model-facing Fleet + Workflow tool wrappers (src/tools/fleet.ts,
// src/tools/workflow.ts). smoke-fleet/smoke-workflow exercise the director ENGINE;
// the tool layer (input validation + dispatch) had no direct coverage. Hermetic:
// a mock ctx records what each tool dispatches, so no provider, no sub-agents.

import { fleetTool } from "../src/tools/fleet.ts";
import type { ToolContext } from "../src/tools/types.ts";
import { workflowTool } from "../src/tools/workflow.ts";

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
	// ── Fleet tool ─────────────────────────────────────────────────────────────
	{
		const goals: string[] = [];
		const ctx = {
			dispatchFleet: async (goal: string) => {
				goals.push(goal);
				return { content: `FLEET ${goal}` };
			},
		} as unknown as ToolContext;

		check("fleet: no dispatch wired -> unavailable error", (await fleetTool.execute({ goal: "x" }, {} as unknown as ToolContext)).isError === true);
		check("fleet: missing goal rejected", (await fleetTool.execute({}, ctx)).isError === true);
		check("fleet: blank goal rejected", (await fleetTool.execute({ goal: "   " }, ctx)).isError === true);
		check("fleet: non-string goal rejected", (await fleetTool.execute({ goal: 42 }, ctx)).isError === true);

		const ok = await fleetTool.execute({ goal: "  map the codebase  " }, ctx);
		check("fleet: valid goal dispatches trimmed, returns dispatch result", !ok.isError && ok.content === "FLEET map the codebase" && goals.at(-1) === "map the codebase");
	}

	// ── Workflow tool ──────────────────────────────────────────────────────────
	{
		const calls: { script: string; args: unknown }[] = [];
		const ctx = {
			dispatchWorkflow: async (script: string, args: unknown) => {
				calls.push({ script, args });
				return { content: `WF ${script}` };
			},
		} as unknown as ToolContext;

		check("workflow: no dispatch wired -> unavailable error", (await workflowTool.execute({ script: "x" }, {} as unknown as ToolContext)).isError === true);
		check("workflow: missing script rejected", (await workflowTool.execute({}, ctx)).isError === true);
		check("workflow: blank script rejected", (await workflowTool.execute({ script: "  " }, ctx)).isError === true);

		calls.length = 0;
		const ok = await workflowTool.execute({ script: "  export const meta={}  ", args: { n: 1 } }, ctx);
		check("workflow: valid script dispatches trimmed", !ok.isError && calls.at(-1)?.script === "export const meta={}");
		check("workflow: object args forwarded", JSON.stringify(calls.at(-1)?.args) === JSON.stringify({ n: 1 }));

		calls.length = 0;
		await workflowTool.execute({ script: "s", args: "not-an-object" }, ctx);
		check("workflow: non-object args -> {} (empty object)", JSON.stringify(calls.at(-1)?.args) === "{}");
	}

	console.error(`\nsmoke-orchestration-tools: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
