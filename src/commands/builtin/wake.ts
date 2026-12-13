import type { LocalCommand } from "../types.ts";

export const wakeCommand: LocalCommand = {
	type: "local",
	name: "wake",
	description: "Legacy alias; always-on local wake/STT is retired in favor of GPT Live voice.",
	async execute() {
		return {
			content:
				"Local wake-word/STT has been retired. Use /voice on for GPT Live terminal dictation or the GPT Live HTML/iPhone voice experience.",
		};
	},
};
