// Svelka EnterPlanMode tool, activates read-only plan/exploration mode.
// Sets the session-mode override to "plan"; the query loop then blocks any
// non-readOnly tool call until ExitPlanMode clears the override.

import { setModeOverride } from "../permission/mode.ts";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";

export const enterPlanModeTool: Tool = {
	name: "EnterPlanMode",
	description:
		"Switch the session into plan mode (read-only exploration). " +
		"While active, all write/edit/command tools are blocked. " +
		"Use this to safely explore the codebase and draft a plan before making any changes. " +
		"Call ExitPlanMode to return to normal operation.",
	inputSchema: {
		type: "object",
		properties: {},
		additionalProperties: false,
	},
	readOnly: true,

	async execute(
		_input: Record<string, unknown>,
		_ctx: ToolContext,
	): Promise<ToolResultData> {
		setModeOverride("plan");
		return {
			content:
				"Entered plan mode: read-only exploration. " +
				"Writes/edits/commands are blocked until you exit plan mode.",
		};
	},
};
