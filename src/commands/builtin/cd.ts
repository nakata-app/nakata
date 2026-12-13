import type { LocalCommand } from "../types.ts";
import { existsSync, statSync } from "node:fs";

// /cd, change the working directory. A real chdir is an interactive TUI action
// (process.chdir mid-session is unsafe for the running engine), so this validates
// the target and is honest about not mutating cwd in headless rather than faking it.
export const cdCommand: LocalCommand = {
	type: "local",
	name: "cd",
	description: "Change the working directory (interactive mode).",
	interactiveOnly: true,
	async execute(input, ctx) {
		const dir = input.args[0]?.trim();
		if (!dir) {
			return { content: "Usage: /cd <dir>", isError: true };
		}
		if (!existsSync(dir) || !statSync(dir).isDirectory()) {
			return { content: `Directory not found: ${dir}`, isError: true };
		}
		return {
			content:
				`Changing the working directory requires a TUI session context (cwd is fixed in headless). ` +
				`Current directory: ${ctx.cwd}. Use /status to see it.`,
		};
	},
};
