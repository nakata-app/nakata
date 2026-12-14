import type { PromptCommand } from "../types.ts";

// /mesh — agent mesh router. Produces a multi-agent orchestration brief using
// the existing Zeus/Fleet/Workflow infrastructure. Recommends which
// orchestration mode to use (Zeus vs Fleet vs Workflow vs direct).
//
// /mesh <task>       → analyze the task, recommend orchestration
// /mesh              → summarize the existing orchestration infrastructure

export const meshCommand: PromptCommand = {
	type: "prompt",
	name: "mesh",
	description:
		"Agent mesh router: analyze a task and recommend orchestration strategy (Zeus/Fleet/Workflow/direct).",
	async execute(input, ctx) {
		const task = input.args.join(" ").trim();

		return {
			prompt: [
				"You are an agent mesh router. Your job is to analyze a task and recommend the best orchestration strategy.",
				"",
				task
					? `Task to route: "${task}"`
					: "Task: describe the mesh routing decision tree and when to use each mode.",
				"",
				"## Decision tree",
				"",
				"1. **Single step, single file?** → Direct (no orchestration needed)",
				"2. **3+ independent reads/greps?** → Zeus (parallel read-only workers, max 8)",
				"3. **3+ independent writes?** → Fleet (parallel agents with worktree isolation)",
				"4. **Multi-stage (research → verify → apply)?** → Workflow (pipeline with phases)",
				"5. **Deep hierarchy, recursive audit?** → Nest (tree of workers, max 3 levels)",
				"",
				"## Analysis criteria",
				"",
				"- **Parallelism**: can subtasks run independently, or are they sequential?",
				"- **Scope**: how many files/modules are touched?",
				"- **Risk**: are changes reversible? do they need verification?",
				"- **Context**: will subtask results bloat the main context?",
				"- **Cost**: is orchestration overhead worth it vs direct execution?",
				"",
				"## Output format",
				"```",
				"MESH ROUTER",
				"",
				`Task: "${task || "general"}"`,
				"",
				"Analysis:",
				"  parallelism: <independent|sequential|mixed>",
				"  scope: <single|few|many>",
				"  risk: <reversible|needs-verify|irreversible>",
				"  context: <lean|moderate|heavy>",
				"",
				"Recommendation: <ZEUS|FLEET|WORKFLOW|NEST|DIRECT>",
				"Reason: <one sentence>",
				"",
				"Plan:",
				"1. <stage/step>",
				"2. ...",
				"```",
				"",
				"If the task is simple enough for direct execution, say so. Do not over-orchestrate.",
			].join("\n"),
			additionalContext: `cwd: ${ctx.cwd}, model: ${ctx.model}`,
		};
	},
};
