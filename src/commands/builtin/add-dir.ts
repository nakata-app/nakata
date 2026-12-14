import type { LocalCommand } from "../types.ts";
import { existsSync, statSync } from "node:fs";

// /add-dir, add a directory to the working set. Multi-directory context is an
// interactive TUI session feature; this validates the target and is honest in
// headless (single cwd) instead of faking a multi-root state.
export const addDirCommand: LocalCommand = {
	type: "local",
	name: "add-dir",
	description: "Add a directory to the working set (interactive mode).",
	interactiveOnly: true,
	async execute(input, ctx) {
		const dir = input.args[0]?.trim();
		if (!dir) {
			return { content: "Usage: /add-dir <dir>", isError: true };
		}
		if (!existsSync(dir) || !statSync(dir).isDirectory()) {
			return { content: `Directory not found: ${dir}`, isError: true };
		}
		return {
			content:
				`Multi-directory support is active in an interactive TUI session. ` +
				`Currently a single working directory: ${ctx.cwd}.`,
		};
	},
};
