import type { LocalCommand } from "../types.ts";

export const exitCommand: LocalCommand = {
	type: "local",
	name: "exit",
	description: "Exit the session.",
	async execute() {
		return { content: "Exiting.", isExit: true };
	},
};
