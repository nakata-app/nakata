// Svelka VerifyPlanExecution tool, the third stage of plan mode (verify).
// After a plan has been drafted (EnterPlanMode) and executed (ExitPlanMode),
// the model reports which plan items succeeded and which failed. This tool is a
// pure reporting/formatting step: it makes no filesystem or external writes and
// works whether or not plan mode is currently active.

import type { Tool, ToolContext, ToolResultData } from "./types.ts";

function asStringList(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return (value as unknown[])
		.filter((x): x is string => typeof x === "string")
		.map((x) => x.trim())
		.filter((x) => x.length > 0);
}

export const verifyPlanExecutionTool: Tool = {
	name: "VerifyPlanExecution",
	description:
		"Verify the outcome of an executed plan. Report which plan items were " +
		"completed (successes) and which were not (failures), plus optional notes. " +
		"Returns a structured verdict: full success, partial success with the " +
		"remaining items listed, or an input error when nothing was reported. " +
		"Works regardless of whether plan mode is currently active.",
	inputSchema: {
		type: "object",
		properties: {
			successes: {
				type: "array",
				items: { type: "string" },
				description: "Plan items that were completed and verified",
			},
			failures: {
				type: "array",
				items: { type: "string" },
				description: "Plan items that were NOT completed or could not be verified",
			},
			notes: {
				type: "string",
				description: "Optional free-form notes about the verification",
			},
		},
		additionalProperties: false,
	},
	readOnly: true,
	concurrencySafe: true,

	async execute(
		input: Record<string, unknown>,
		_ctx: ToolContext,
	): Promise<ToolResultData> {
		const successes = asStringList(input.successes);
		const failures = asStringList(input.failures);
		const notes =
			typeof input.notes === "string" ? input.notes.trim() : "";

		if (successes.length === 0 && failures.length === 0) {
			return {
				content:
					"Provide at least one item in successes or failures to verify.",
				isError: true,
			};
		}

		const total = successes.length + failures.length;
		const notesSuffix = notes ? `\nNotes: ${notes}` : "";

		if (failures.length === 0) {
			return {
				content: `Plan verified. ${successes.length}/${total} items completed.${notesSuffix}`,
			};
		}

		const missing = failures.map((f) => `  - ${f}`).join("\n");
		return {
			content:
				`Partial success. ${successes.length}/${total} items completed. ` +
				`${failures.length} remaining:\n${missing}${notesSuffix}`,
		};
	},
};
