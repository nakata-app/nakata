import type { LocalCommand } from "../types.ts";

export const compactCommand: LocalCommand = {
	type: "local",
	name: "compact",
	description: "Summarise & trim the conversation context (interactive mode).",
	interactiveOnly: true,
	async execute() {
		return {
			content:
				"/compact has no effect in headless (-p is a single query). " +
				"Automatic compaction already runs inside the query loop; manual " +
				"/compact is meaningful in the interactive REPL.",
		};
	},
};
