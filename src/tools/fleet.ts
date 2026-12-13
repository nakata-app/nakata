// Svelka Fleet tool, the Director's auto-orchestration primitive (Fugu-inspired).
// The Director calls this with a single goal; Fleet auto-decomposes via a cheap
// router model, fans out parallel Zeus workers, merges results programmatically
// (0 tokens), and returns one aggregated report with token breakdown.
//
// Token economy vs sequential: ~150 (router) + N*~80 (workers) vs N*~8000
// (full system prompt per sequential turn).

import type { Tool, ToolContext, ToolResultData } from "./types.ts";

export const fleetTool: Tool = {
	name: "Fleet",
	description:
		"Auto-decompose a goal, fan out parallel read-only workers (Zeus), and " +
		"return a merged report. Fleet uses a cheap router model to break the goal " +
		"into independent investigation tasks, dispatches them concurrently, and " +
		"merges findings programmatically. Best for: multi-faceted investigations " +
		"where independent parts can be explored in parallel (codebase mapping, " +
		"multi-file review, cross-cutting searches, comparative analysis). " +
		"Workers are read-only; you handle the writes. Token-efficient: router " +
		"micro-prompt + worker micro-prompts instead of full system prompt per turn.",
	inputSchema: {
		type: "object",
		properties: {
			goal: {
				type: "string",
				description:
					"The investigation goal. Fleet auto-decomposes it into parallel " +
					"worker tasks (scout, reader, searcher, tester, verifier, reviewer, " +
					"webscout, linter). Be specific about what you need to find out.",
			},
		},
		required: ["goal"],
		additionalProperties: false,
	},
	readOnly: true,
	concurrencySafe: false, // spawns sub-agents, not safe to overlap

	async execute(
		input: Record<string, unknown>,
		ctx: ToolContext,
	): Promise<ToolResultData> {
		if (!ctx.dispatchFleet) {
			return {
				content: "Fleet dispatch is not available in this context",
				isError: true,
			};
		}
		const goal = typeof input.goal === "string" ? input.goal.trim() : "";
		if (!goal) {
			return { content: "goal is required and must be a non-empty string", isError: true };
		}
		return ctx.dispatchFleet(goal);
	},
};
