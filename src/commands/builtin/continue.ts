import type { LocalCommand } from "../types.ts";
import { listSessions } from "../../session/store.ts";

export const continueCommand: LocalCommand = {
	type: "local",
	name: "continue",
	description: "Continue the most recent session (interactive only).",
	async execute(_input, ctx) {
		const sessions = listSessions(ctx.cwd, undefined, {
			limit: 1,
			includeFirstUserLine: false,
		});
		if (sessions.length === 0) {
			return { content: "No previous session to continue." };
		}
		const s = sessions[0]!;
		return {
			content:
				`Most recent session: ${s.id.slice(0, 8)} from ${new Date(s.mtimeMs).toISOString().replace("T", " ").slice(0, 16)}. ` +
				"In the TUI, run /continue to load it directly.",
		};
	},
};
