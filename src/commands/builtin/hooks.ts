import type { LocalCommand } from "../types.ts";
import { normalizeHookSettings } from "../../hooks/config.ts";

/**
 * /hooks, list the configured lifecycle hooks (settings.hooks) by event. Hooks run
 * shell commands at lifecycle points (PreToolUse, Stop, …) and are a real
 * automation/security surface; like /permissions, the user should be able to see
 * what is wired without opening the settings file. Read-only.
 */
export const hooksCommand: LocalCommand = {
	type: "local",
	name: "hooks",
	description: "List configured lifecycle hooks (from settings.hooks) by event.",
	async execute(_input, ctx) {
		// Silence config warnings here, this is a read-only view, not a load.
		const hooks = normalizeHookSettings(ctx.settings.hooks, () => {});
		const entries = Object.entries(hooks);
		if (entries.length === 0) {
			return {
				content:
					'No hooks configured. Add them under "hooks" in .svelka/settings.json, ' +
					'e.g. {"hooks":{"PreToolUse":[{"matcher":"Bash","hooks":' +
					'[{"type":"command","command":"..."}]}]}}.',
			};
		}
		const lines = ["Configured hooks (settings.hooks):"];
		for (const [event, groups] of entries) {
			for (const g of groups ?? []) {
				const m = g.matcher ? ` [matcher: ${g.matcher}]` : "";
				for (const h of g.hooks) {
					const cmd =
						h.command.length > 70 ? `${h.command.slice(0, 67)}...` : h.command;
					lines.push(`  ${event}${m}: ${cmd}`);
				}
			}
		}
		return { content: lines.join("\n") };
	},
};
