import type { LocalCommand } from "../types.ts";

export const vimCommand: LocalCommand = {
	type: "local",
	name: "vim",
	description: "Toggle vim modal editing on the input line (TUI).",
	interactiveOnly: true,
	async execute() {
		return {
			content:
				"Vim modal editing is an interactive TUI feature. Run /vim inside the " +
				"TUI to toggle it (Esc → normal mode: i/a/A/I, h/l/0/$, x/D/C).",
		};
	},
};
