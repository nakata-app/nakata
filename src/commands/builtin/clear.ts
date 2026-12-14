import type { LocalCommand } from "../types.ts";

export const clearCommand: LocalCommand = {
	type: "local",
	name: "clear",
	description: "Clear the conversation context (interactive mode).",
	interactiveOnly: true,
	async execute() {
		return {
			content:
				"/clear has no effect in headless (-p is a single query). " +
				"It is meaningful in the interactive REPL; start a fresh run instead.",
		};
	},
};
