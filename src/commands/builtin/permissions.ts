import type { LocalCommand } from "../types.ts";
import type {
	PermissionConfig,
	PathRule,
	ShellRule,
	ToolRule,
} from "../../permission/types.ts";

// Read-only tools the engine always permits unless explicitly denied (mirror of
// ALWAYS_PERMITTED_TOOLS in permission/engine.ts, kept in sync by the smoke test).
const ALWAYS_PERMITTED =
	"Read, Glob, Grep, LS, WebSearch, TodoWrite, Schedule, AskUserQuestion";

/**
 * /permissions, show the active permission mode and the full allow/deny/rule set.
 * /config shows only the mode; this surfaces the actual rules so the user can see
 * what is auto-approved, asked, or blocked. Read-only (editing is via settings
 * files or the --allowedTools/--disallowedTools flags).
 */
export const permissionsCommand: LocalCommand = {
	type: "local",
	name: "permissions",
	description: "Show the active permission mode and allow/deny/ask rules.",
	async execute(_input, ctx) {
		// Prefer the effective config (settings + CLI flags + env mode) threaded by
		// the entrypoint; fall back to the raw settings if a caller didn't supply it.
		const p =
			ctx.permissions ??
			(ctx.settings.permissions as PermissionConfig | undefined) ??
			{};
		const list = (xs?: string[]): string =>
			xs && xs.length ? xs.map((r) => `    ${r}`).join("\n") : "    (none)";

		const lines: string[] = [
			"Nakata permissions",
			`  mode:   ${p.mode ?? "default"}`,
			`  always-permitted (read-only): ${ALWAYS_PERMITTED}`,
			"  allow:",
			list(p.allow),
			"  deny (absolute, overrides every mode, including bypassPermissions):",
			list(p.deny),
		];

		const r = p.rules;
		if (r?.pathRules?.length) {
			lines.push("  path rules:");
			for (const pr of r.pathRules as PathRule[]) {
				lines.push(`    ${pr.behavior.toUpperCase()} ${pr.toolType} ${pr.pattern}`);
			}
		}
		if (r?.shellRules?.length) {
			lines.push("  shell rules:");
			for (const sr of r.shellRules as ShellRule[]) {
				lines.push(`    ${sr.behavior.toUpperCase()} ${sr.content}`);
			}
		}
		if (r?.toolRules?.length) {
			lines.push("  tool rules:");
			for (const tr of r.toolRules as ToolRule[]) {
				lines.push(`    ${tr.behavior.toUpperCase()} ${tr.toolName}`);
			}
		}

		lines.push(
			"  edit: .svelka/settings.json (permissions.allow / deny / rules) " +
				"or the --allowedTools / --disallowedTools / --permission-mode flags.",
		);
		return { content: lines.join("\n") };
	},
};
