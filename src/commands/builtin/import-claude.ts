import { homedir } from "node:os";
import { join } from "node:path";
import type { LocalCommand } from "../types.ts";
import { loadSettingsFile, persistUserAllowRules } from "../../config/settings.ts";

/**
 * One-way, additive migration from Claude's global settings.json. Only
 * permissions.allow is imported: it can only expand what is already allowed,
 * never weaken a policy. model/hooks/plugins are left out on purpose, those
 * are execution/credential surfaces that must stay an explicit Nakata choice.
 */
export const importClaudeCommand: LocalCommand = {
	type: "local",
	name: "import-claude",
	description: "Copy allow-listed permissions from Claude's settings.json into Nakata's user settings.",
	async execute(_input, ctx) {
		const home = homedir();
		const sourcePath = join(home, ".claude", "settings.json");
		const { data, errors } = loadSettingsFile(sourcePath);
		if (errors.length > 0) {
			return { content: `Could not read ${sourcePath}: ${errors.join("; ")}`, isError: true };
		}
		if (Object.keys(data).length === 0) {
			return { content: `No Claude settings found at ${sourcePath}.`, isError: true };
		}
		const permissions = data.permissions;
		const allow =
			permissions && typeof permissions === "object" && !Array.isArray(permissions)
				? (permissions as Record<string, unknown>).allow
				: undefined;
		const rules = Array.isArray(allow)
			? allow.filter((rule): rule is string => typeof rule === "string" && rule.length > 0)
			: [];
		if (rules.length === 0) {
			return { content: `${sourcePath} has no permissions.allow rules to import.` };
		}
		const added = persistUserAllowRules(rules, ctx.cwd, home);
		const lines = [
			`Read ${sourcePath}: ${rules.length} allow rule(s).`,
			added.length > 0
				? `Added ${added.length} new rule(s) to Nakata's user settings:`
				: "All of them were already present, nothing to add.",
			...added.map((rule) => `  ${rule}`),
			"",
			"Not imported (left as an explicit Nakata choice): model, hooks, plugins.",
		];
		return { content: lines.join("\n") };
	},
};
