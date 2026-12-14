import type { LocalCommand } from "../types.ts";

export const copyCommand: LocalCommand = {
	type: "local",
	name: "copy",
	description: "Copy the last assistant response to the clipboard (interactive mode).",
	interactiveOnly: true,
	async execute() {
		// The interactive TUI intercepts /copy and performs the real clipboard write
		// (it has the message history); this entry exists so /copy shows in /help and
		// the slash autocomplete. In headless there is no transcript to copy.
		return {
			content:
				"/copy copies the last response to the clipboard in the interactive REPL; " +
				"it has no effect in headless (-p).",
		};
	},
};
