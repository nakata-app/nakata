import type { LocalCommand } from "../types.ts";

// /answer -- show the last normal model (assistant) response in a full-width
// scrollable overlay panel. TUI-only: the immediate-mode TUI intercepts this
// command and opens the overlay from the last assistant transcript row.
// This stub registers the command so it appears in /help and autocomplete.
export const answerCommand: LocalCommand = {
	type: "local",
	name: "answer",
	description: "Show the last model response in a full-screen overlay panel.",
	interactiveOnly: true,
	async execute() {
		return { content: "/answer is only available in interactive mode." };
	},
};
