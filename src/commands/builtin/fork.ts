import { forkSession } from "../../session/store.ts";
import { copySessionTasks } from "../../tasks/store.ts";
import type { LocalCommand } from "../types.ts";

export const forkCommand: LocalCommand = {
	type: "local",
	name: "fork",
	description: "Fork the current conversation into an independent copy (alias: /branch).",
	async execute(_input, ctx) {
		try {
			const forked = forkSession(ctx.sessionId, ctx.cwd);
			copySessionTasks(
				{ cwd: ctx.cwd, sessionId: ctx.sessionId },
				{ cwd: ctx.cwd, sessionId: forked.id },
			);
			return {
				content: `Forked independent session ${forked.id.slice(0, 8)} from ${ctx.sessionId.slice(0, 8)}. Run /resume ${forked.id.slice(0, 8)} to switch.`,
			};
		} catch (error) {
			return {
				content: `Could not fork session: ${error instanceof Error ? error.message : String(error)}`,
				isError: true,
			};
		}
	},
};
