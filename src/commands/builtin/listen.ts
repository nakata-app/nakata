import type { LocalCommand } from "../types.ts";

export const listenCommand: LocalCommand = {
	type: "local",
	name: "listen",
	description: "Legacy alias; voice input now uses GPT Live via /voice on.",
	interactiveOnly: true,
	async execute() {
		return {
			content:
				"Local STT has been retired. Use /voice on; terminal Space dictation and the HTML/iPhone voice path both use GPT Live.",
		};
	},
};
