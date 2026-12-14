import type { LocalCommand } from "../types.ts";

export const terminalCommand: LocalCommand = {
	type: "local",
	name: "terminal",
	description: "Hand the TTY over to a real shell (Nakata interactive mode).",
	interactiveOnly: true,
	async execute() {
		return {
			content:
				"/terminal is interactive-only: it releases the alt screen and raw " +
				"mode to a real shell. In headless mode there is no TTY to hand over.",
		};
	},
};
