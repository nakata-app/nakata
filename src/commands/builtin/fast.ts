import type { LocalCommand } from "../types.ts";

// /fast, switch the active model to a faster variant. The real model swap is an
// interactive TUI action (it mutates live session state); this entry registers the
// command so it shows in /help and slash autocomplete, and is honest in headless
// instead of faking a switch.
export const fastCommand: LocalCommand = {
	type: "local",
	name: "fast",
	description: "Switch the active model to a faster variant (interactive mode).",
	interactiveOnly: true,
	async execute() {
		return {
			content:
				"/fast switches the active model to a faster variant (interactive TUI). " +
				"For a fast switch right now: /model claude-haiku-4-5-20251001",
		};
	},
};
