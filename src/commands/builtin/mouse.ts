import type { LocalCommand } from "../types.ts";

export const mouseCommand: LocalCommand = {
	type: "local",
	name: "mouse",
	description: "Configure TUI mouse mode: picker, select, full, copy, or native.",
	interactiveOnly: true,
	async execute(input) {
		const mode = input.args[0]?.trim().toLowerCase();
		if (!mode) {
			return {
				content:
					"Mouse mode is an interactive TUI setting. Run /mouse in the TUI for a picker, or /mouse select | full | copy | native | off. Native/off restores terminal-managed selection and Cmd+C.",
			};
		}
		if (mode === "select" || mode === "full" || mode === "copy" || mode === "off" || mode === "native") {
			return { content: `Mouse mode set to ${mode === "native" ? "off (native terminal selection)" : mode} (TUI).` };
		}
		return {
			content: `Invalid mouse mode: "${mode}". Usage: /mouse select | full | copy | native | off.`,
			isError: true,
		};
	},
};
