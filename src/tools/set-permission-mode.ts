// Svelka SetPermissionMode tool, switches the session mode override.
// The model can move between every permission mode on request. Sets the
// session-mode override; the query loop and the TUI badge both follow it.

import { setModeOverride, clearModeOverride } from "../permission/mode.ts";
import type { Tool, ToolContext, ToolResultData } from "./types.ts";

const MODES = [
	"default",
	"acceptEdits",
	"plan",
	"autoMode",
	"bypassPermissions",
] as const;

export const setPermissionModeTool: Tool = {
	name: "SetPermissionMode",
	description:
		"Switch the session to a named permission mode. Modes: default (ask before " +
		"every non-read-only call), acceptEdits (auto-approve edits), plan " +
		"(read-only exploration; writes/edits/commands blocked), autoMode (safe " +
		"auto-approve of classified-safe calls; the next user message arms a " +
		"goal-locked loop), bypassPermissions (approve everything, deny rules " +
		"still win). Call SetPermissionMode with mode \"default\" to restore " +
		"normal operation.",
	inputSchema: {
		type: "object",
		properties: {
			mode: {
				type: "string",
				enum: [...MODES],
				description:
					"Target permission mode. default restores the configured behaviour.",
			},
		},
		required: ["mode"],
		additionalProperties: false,
	},
	readOnly: true,

	async execute(
		input: Record<string, unknown>,
		_ctx: ToolContext,
	): Promise<ToolResultData> {
		const mode = String(input.mode ?? "");
		if (!(MODES as readonly string[]).includes(mode)) {
			return {
				content: `Unknown permission mode "${mode}". Available: ${MODES.join(", ")}.`,
				isError: true,
			};
		}
		if (mode === "default") clearModeOverride();
		else setModeOverride(mode as (typeof MODES)[number]);
		const label: Record<string, string> = {
			default: "default (ask before non-read-only calls)",
			acceptEdits: "accept edits (edits auto-approved)",
			plan: "plan (read-only exploration)",
			autoMode: "auto (safe auto-approve; next message arms the goal loop)",
			bypassPermissions: "bypass (everything approved, deny rules still win)",
		};
		return {
			content: `Permission mode set to ${mode}: ${label[mode]}.`,
		};
	},
};
