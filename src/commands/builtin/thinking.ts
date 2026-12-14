import type { LocalCommand } from "../types.ts";

// /thinking, show or hide the model's reasoning ("thinking") blocks in the TUI.
//
// This does NOT stop the model from thinking. Reasoning models still produce their
// chain-of-thought; this only folds that text away in the interactive view (the same
// state Ctrl+T toggles). The TUI intercepts /thinking and flips the live fold state;
// this registry entry exists for /help, slash autocomplete, and an honest headless
// reply (headless streams thinking to stderr, there is nothing to fold there).
const SHOW = new Set(["on", "show", "1"]);
const HIDE = new Set(["off", "hide", "0"]);

export const thinkingCommand: LocalCommand = {
	type: "local",
	name: "thinking",
	description: "Show or hide the reasoning blocks in the TUI (on | off).",
	interactiveOnly: true,
	async execute(input) {
		const arg = input.args[0]?.trim().toLowerCase();
		if (!arg) {
			return {
				content:
					"Shows or hides the reasoning (thinking) blocks in the TUI, same as Ctrl+T. " +
					"Usage: /thinking on | off. (Does not stop the model from thinking, only folds the text away.)",
			};
		}
		if (SHOW.has(arg)) {
			return { content: "Thinking blocks shown (TUI)." };
		}
		if (HIDE.has(arg)) {
			return { content: "Thinking blocks hidden (TUI, Ctrl+T to show)." };
		}
		return {
			content: `Invalid value: "${arg}". Usage: /thinking on | off.`,
			isError: true,
		};
	},
};
