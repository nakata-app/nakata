// Svelka Workflow tool, JavaScript workflow execution.
// The model calls this tool with a script; the runtime executes it with
// agent()/parallel()/pipeline()/phase()/log() and returns structured results.

import type { Tool, ToolContext, ToolResultData } from "./types.ts";

export const workflowTool: Tool = {
	name: "Workflow",
	description:
		"Execute a multi-phase READ-ONLY workflow script with bounded parallel agents. " +
		"The script has access to: agent(prompt, opts?) to spawn Zeus workers, " +
		"parallel(thunks) for concurrent execution with barrier, " +
		"pipeline(items, ...stages) for streaming pipeline, " +
		"phase(title) to declare a phase, log(msg) for progress, " +
		"args for input data, and budget for token tracking. " +
		"The script must start with: " +
		"export const meta = { name: '...', description: '...', phases: [{title:'...'}] }. " +
		"Use for: complex multi-step investigations, parallel code review, " +
		"adversarial verification, research sweeps, and any task that benefits " +
		"from structured multi-agent orchestration. Workflow workers cannot mutate files; " +
		"route implementation through SwarmStart so writes serialize behind verifier barriers. " +
		"For simple read-only parallel dispatch prefer the Fleet or Zeus tools.",
	inputSchema: {
		type: "object",
		properties: {
			script: {
				type: "string",
				description:
					"The workflow script (JavaScript). Must start with " +
					"`export const meta = { name: '...', description: '...' }`. " +
					"Uses: agent(prompt, opts?), parallel(thunks), pipeline(items, ...stages), " +
					"phase(title), log(msg), args, budget. " +
					"agent() spawns a Zeus worker and returns its text output. " +
					"Agent opts: { label?, phase?, profile?, maxTurns?, schema?, model?, instructions? }. " +
					"model overrides the model for that agent (cheap for mechanical stages, stronger for verify). " +
					"instructions is a persona/system prompt for that agent (custom agentType, e.g. a security reviewer). " +
					"Profiles: scout, reader, searcher, tester, linter, webscout, verifier, reviewer.",
			},
			args: {
				type: "object",
				description:
					"Optional input data available to the script as the `args` global. " +
					"Pass structured data (goal, file paths, options) here.",
				additionalProperties: true,
			},
		},
		required: ["script"],
		additionalProperties: false,
	},
	readOnly: true,
	concurrencySafe: false,

	async execute(
		input: Record<string, unknown>,
		ctx: ToolContext,
	): Promise<ToolResultData> {
		if (!ctx.dispatchWorkflow) {
			return {
				content: "Workflow execution is not available in this context",
				isError: true,
			};
		}
		const script = typeof input.script === "string" ? input.script.trim() : "";
		if (!script) {
			return { content: "script is required and must be a non-empty string", isError: true };
		}
		const args: Record<string, unknown> =
			typeof input.args === "object" && input.args !== null
				? input.args as Record<string, unknown>
				: {};
		const workflowPromise = ctx.dispatchWorkflow(script, args);
		if (!ctx.backgroundSignal) {
			return workflowPromise;
		}
		if (ctx.backgroundSignal.aborted) {
			void workflowPromise.catch(() => undefined);
			return {
				content: "Workflow detached to background. Workers continue running asynchronously.",
				isError: false,
			};
		}
		return Promise.race([
			workflowPromise,
			new Promise<ToolResultData>((resolve) => {
				ctx.backgroundSignal?.addEventListener(
					"abort",
					() => {
						resolve({
							content: "Workflow detached to background. Workers continue running asynchronously.",
							isError: false,
						});
					},
					{ once: true },
				);
			}),
		]);
	},
};
