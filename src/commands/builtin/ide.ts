import type { LocalCommand } from "../types.ts";
import { execFileNoThrow } from "../../utils/execFileNoThrow.ts";
import { join } from "node:path";

// Ordered by preference. Each entry: [editor-name, command, args-before-path]
const EDITORS: [string, string, string[]][] = [
	["Cursor", "cursor", []],
	["VS Code", "code", []],
	["Zed", "zed", []],
	["Windsurf", "windsurf", []],
];

export const ideCommand: LocalCommand = {
	type: "local",
	name: "ide",
	description: "Open the current working directory (or a file) in your IDE.",
	async execute(input, ctx) {
		const target = input.args[0]
			? join(ctx.cwd, input.args[0])
			: ctx.cwd;

		// Try each editor in preference order
		for (const [name, cmd, pre] of EDITORS) {
			const result = await execFileNoThrow(cmd, [...pre, target]);
			if (result.code === 0) {
				return { content: `Opened in ${name}: ${target}` };
			}
		}

		// No editor found: explain how to wire one
		const tried = EDITORS.map(([n, c]) => `  ${n}: ${c}`).join("\n");
		return {
			content: [
				"No supported IDE found on PATH. Tried:",
				tried,
				"",
				"Install one of the above editors or open the directory manually:",
				`  ${target}`,
			].join("\n"),
			isError: true,
		};
	},
};
