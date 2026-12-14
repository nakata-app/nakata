// Svelka SendMessage tool, resume a previously spawned sub-agent. The Agent tool
// returns an agent id; SendMessage(agent_id, prompt) feeds a new user message to
// that exact sub-agent (its context, tools, and read-file state intact) instead
// of starting a fresh one. The continuation is provided by ctx.continueAgent,
// wired by the entrypoint and sharing spawnAgent's in-memory session store.

import type { Tool, ToolContext, ToolResultData } from "./types.ts";

export const sendMessageTool: Tool = {
	name: "SendMessage",
	description:
		"Continue a sub-agent you previously launched with Agent. Pass the agent_id " +
		"that the Agent result reported, plus a follow-up prompt. The sub-agent " +
		"resumes with its full prior conversation, tools, and read files, so you can " +
		"ask follow-ups without re-explaining context. A fresh Agent call instead " +
		"starts from zero. Use SendMessage to iterate; use Agent to start anew.",
	inputSchema: {
		type: "object",
		properties: {
			agent_id: {
				type: "string",
				description: "The id of a sub-agent returned by a prior Agent call.",
			},
			prompt: {
				type: "string",
				description: "The follow-up message for that sub-agent.",
			},
			model: {
				type: "string",
				description: "Optional model override for this follow-up turn (switches the sub-agent's model while keeping its full conversation).",
			},
		},
		required: ["agent_id", "prompt"],
		additionalProperties: false,
	},
	readOnly: false,

	async execute(
		input: Record<string, unknown>,
		ctx: ToolContext,
	): Promise<ToolResultData> {
		const agentId = typeof input.agent_id === "string" ? input.agent_id : "";
		const prompt = typeof input.prompt === "string" ? input.prompt : "";
		if (!agentId.trim()) {
			return { content: "agent_id is required and must be a non-empty string", isError: true };
		}
		if (!prompt.trim()) {
			return { content: "prompt is required and must be a non-empty string", isError: true };
		}
		if (!ctx.continueAgent) {
			return {
				content: "sub-agent continuation is not available in this context",
				isError: true,
			};
		}
		const model = typeof input.model === "string" && input.model.trim() ? input.model.trim() : undefined;
		return ctx.continueAgent({ agentId, prompt, ...(model ? { model } : {}) });
	},
};
