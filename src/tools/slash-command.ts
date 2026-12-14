// SlashCommand tool, lets the MODEL invoke a safe, read-only slash command
// (e.g. /status, /help, /model) and get its text back. State-mutating and
// session-control commands (/exit, /clear, /compact, /init) are USER-only and
// are rejected here. Dispatch itself is wired by the entrypoint via
// ctx.runSlashCommand (kept off the core ToolContext shape's hot path).

import type { Tool } from "./types.ts";

// The allow-list the model may call. Deliberately small + read-only.
const MODEL_ALLOWED = new Set(["help", "status", "model"]);

export const slashCommandTool: Tool = {
	name: "SlashCommand",
	description:
		"Run a safe slash command to inspect session state and get its text output. " +
		"Allowed: /help, /status, /model. Pass the name without the leading slash.",
	inputSchema: {
		type: "object",
		properties: {
			command: {
				type: "string",
				description: "Command name without the leading slash (e.g. 'status').",
			},
			args: {
				type: "array",
				items: { type: "string" },
				description: "Optional arguments.",
			},
		},
		required: ["command"],
		additionalProperties: false,
	},
	readOnly: true,
	async execute(input, ctx) {
		const name = String(input.command ?? "").replace(/^\//, "").trim();
		const args = Array.isArray(input.args)
			? (input.args as unknown[]).map((a) => String(a))
			: [];

		if (!name) {
			return { content: "SlashCommand: no command given.", isError: true };
		}
		if (!MODEL_ALLOWED.has(name)) {
			return {
				content: `SlashCommand: '/${name}' is not available to the model (user-only or unknown). Allowed: /help, /status, /model.`,
				isError: true,
			};
		}
		if (!ctx.runSlashCommand) {
			return {
				content: "SlashCommand: dispatch is not wired in this context.",
				isError: true,
			};
		}
		return ctx.runSlashCommand(name, args);
	},
};
