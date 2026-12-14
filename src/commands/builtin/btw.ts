import type { LocalCommand } from "../types.ts";

// /btw <question> -- one-shot side question with full conversation context.
// TUI collects all user/assistant messages as context, fires a single-turn query
// (no tools, compaction enabled, not saved).
// This stub registers the command so it appears in /help.
export const btwCommand: LocalCommand = {
	type: "local",
	name: "btw",
	description:
		"Ask a quick side question with full conversation context (no tools, not saved).",
	interactiveOnly: true,
	async execute(input) {
		const q = input.args.join(" ").trim();
		if (!q) return { content: "Usage: /btw <question>" };
		return { content: "/btw is only available in interactive mode." };
	},
};
