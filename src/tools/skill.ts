// Skill tool, lets the MODEL invoke a discovered skill (a reusable instruction
// bundle from a SKILL.md). It loads the skill body and returns it for the model
// to follow. Skills carry NO code, only instructions: any action a skill
// describes still runs through the normal, permission-gated tools. Discovery and
// loading are wired by the entrypoint via ctx.loadSkill (kept off the core
// ToolContext hot path).

import type { Tool } from "./types.ts";

export const skillTool: Tool = {
	name: "Skill",
	description:
		"Invoke a skill: a reusable bundle of instructions for a specific task. " +
		"Pass the skill's name and its full instructions are returned for you to " +
		"follow. Use a skill when its description matches what you are about to do.",
	inputSchema: {
		type: "object",
		properties: {
			skill: {
				type: "string",
				description:
					"The skill name to invoke, as listed under available skills.",
			},
			args: {
				type: "string",
				description: "Optional free-form arguments passed to the skill.",
			},
		},
		required: ["skill"],
		additionalProperties: false,
	},
	readOnly: true,
	async execute(input, ctx) {
		const name = String(input.skill ?? "").trim();
		const args = input.args == null ? "" : String(input.args).trim();
		if (!name) {
			return { content: "Skill: no skill name given.", isError: true };
		}
		if (!ctx.loadSkill) {
			return {
				content: "Skill: skill loading is not wired in this context.",
				isError: true,
			};
		}
		return ctx.loadSkill(name, args);
	},
};
