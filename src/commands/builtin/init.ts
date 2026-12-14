import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LocalCommand } from "../types.ts";

const TEMPLATE = {
	model: "deepseek-v4.1-flash",
	permissions: { mode: "default", allow: [], deny: [] },
	hooks: {},
};

export const initCommand: LocalCommand = {
	type: "local",
	name: "init",
	description: "Create a .nakata/ project config (settings.json) in the cwd.",
	async execute(_input, ctx) {
		const dir = join(ctx.cwd, ".nakata");
		const file = join(dir, "settings.json");
		if (existsSync(file)) {
			return { content: `Already initialised: ${file}` };
		}
		try {
			mkdirSync(dir, { recursive: true });
			writeFileSync(file, JSON.stringify(TEMPLATE, null, 2) + "\n", "utf8");
			return { content: `Created ${file}` };
		} catch (err) {
			return {
				content: `Failed to initialise: ${err instanceof Error ? err.message : String(err)}`,
				isError: true,
			};
		}
	},
};
