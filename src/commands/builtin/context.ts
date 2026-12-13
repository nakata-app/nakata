import type { PromptCommand } from "../types.ts";

// /context, expands to a model prompt asking for a concise summary of the
// current working context. PromptCommand (per command-system-design spec):
// it does not read the model's token window directly; it asks the model to
// report where things stand, grounded in the session facts below.
export const contextCommand: PromptCommand = {
	type: "prompt",
	name: "context",
	description:
		"Summarize the current working context: what we're doing, the state, and the next step.",
	async execute(_input, ctx) {
		return {
			prompt:
				"Summarize the current working context concisely. Lead with the outcome: " +
				"what we have been working on, the current state, and the single most useful next step. " +
				"Base this strictly on the conversation so far, do not invent progress that did not happen; " +
				"if something is unverified, say so.",
			additionalContext:
				`Session facts: model=${ctx.model}, cwd=${ctx.cwd}, ` +
				`session=${ctx.sessionId}, tools=${ctx.toolNames.length}, ` +
				`commands=${ctx.commands.length}.`,
		};
	},
};
