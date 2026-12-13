// Svelka Agent tool, launch an autonomous sub-agent for a multi-step task.
// The actual spawning is provided by ctx.spawnAgent (wired by the entrypoint),
// which runs a nested runQuery. Sub-agents cannot launch further
// sub-agents (the spawner removes Agent from the sub-tool-set).

import type { Tool, ToolContext, ToolResultData } from "./types.ts";
import { agentRegistry } from "../agents/registry.ts";
import { readAgentMemory } from "../agents/loader.ts";

export const agentTool: Tool = {
	name: "Agent",
	description:
		"Launch a sub-agent to autonomously handle a complex, multi-step task. " +
		"Provide a SELF-CONTAINED prompt: the sub-agent does not see this " +
		"conversation, only what you pass. It runs with its own tools and returns " +
		"its final text result. Use for focused research, broad searches, or work " +
		"that would clutter the main thread. Sub-agents cannot launch sub-agents.",
	inputSchema: {
		type: "object",
		properties: {
			description: {
				type: "string",
				description: "A short (3-5 word) description of the task.",
			},
			prompt: {
				type: "string",
				description:
					"The full, self-contained task for the sub-agent to perform.",
			},
			subagent_type: {
				type: "string",
				description: "Optional sub-agent type/role hint.",
			},
			model: {
				type: "string",
				description: "Optional model override for this sub-agent (e.g. a lighter/faster model for research or a stronger model for deep analysis).",
			},
			run_in_background: {
				type: "boolean",
				description: "If true, start the sub-agent in the background and return its agent_id immediately.",
			},
		},
		required: ["prompt"],
		additionalProperties: false,
	},
	readOnly: false,

	async execute(
		input: Record<string, unknown>,
		ctx: ToolContext,
	): Promise<ToolResultData> {
		const prompt = typeof input.prompt === "string" ? input.prompt : "";
		if (!prompt.trim()) {
			return {
				content: "prompt is required and must be a non-empty string",
				isError: true,
			};
		}
		if (!ctx.spawnAgent) {
			return {
				content: "sub-agents are not available in this context",
				isError: true,
			};
		}
		const subagentType =
			typeof input.subagent_type === "string" ? input.subagent_type : undefined;

		// Look up persistent agent definition if subagent_type matches a name.
		const def = subagentType ? agentRegistry.get(subagentType) : undefined;

		// Merge per-agent persistent memory + definition instructions.
		const memory = def ? readAgentMemory(def.name, ctx.cwd) : undefined;
		const agentInstructions =
			[memory, def?.instructions].filter(Boolean).join("\n\n") || undefined;

		const explicitModel =
			typeof input.model === "string" && input.model.trim() ? input.model.trim() : undefined;
		const runInBackground = input.run_in_background === true;

		return ctx.spawnAgent({
			prompt,
			description:
				typeof input.description === "string" ? input.description : undefined,
			subagentType,
			allowedTools: def?.tools,
			disallowedTools: def?.disallowedTools,
			agentInstructions,
			isolation: runInBackground ? "background" : def?.isolation,
			model: explicitModel ?? def?.model,
		});
	},
};
