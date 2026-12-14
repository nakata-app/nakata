import type { LocalCommand } from "../types.ts";
import { loadThemeName, saveThemeName, themeNames } from "../../tui2/shared/theme.ts";

// Theme groups for cleaner /theme output: mineral family, vivid single-hue
// palettes, Nakata signature themes, sampled studio palettes, and lab
// experiments. Grouped names are validated against themeNames(), and any
// ungrouped theme still shows under "Other" so future additions never hide.
const THEME_GROUPS: Array<[string, string[]]> = [
	["Ledger", ["ledger", "ledger-emerald", "zen", "studio"]],
	["Mineral", ["graphite", "cobalt", "amethyst", "amber"]],
	["Vivid", ["phosphor", "synthwave", "abyss", "ember", "sakura"]],
	["Signature", ["titanium", "monolith", "signature", "ozgun", "zenith", "svelka", "loom", "mint"]],
	["Studio", ["slate", "obsidian", "forging", "waving", "lava", "onyx"]],
	["Lab", ["cyan-lab", "sailor"]],
	["Fun", ["eva", "eva-v2", "pikachu"]],
];

function themeGroups(): Array<[string, string[]]> {
	const all = themeNames();
	const known = new Set(all);
	const groups: Array<[string, string[]]> = [];
	const grouped = new Set<string>();
	for (const [label, names] of THEME_GROUPS) {
		const live = names.filter((n) => known.has(n));
		if (live.length === 0) continue;
		for (const n of live) grouped.add(n);
		groups.push([label, live]);
	}
	const rest = all.filter((n) => !grouped.has(n));
	if (rest.length > 0) groups.push(["Other", rest]);
	return groups;
}

export const themeCommand: LocalCommand = {
	type: "local",
	name: "theme",
	description: "Show or set the TUI colour theme.",
	async execute(input) {
		const name = input.args[0];
		const current = loadThemeName();

		if (!name) {
			const lines: string[] = [];
			for (const [group, names] of themeGroups()) {
				lines.push(`${group}:`);
				for (const n of names) {
					const marker = n === current ? " (current)" : "";
					lines.push(`  ${n}${marker}`);
				}
			}
			lines.push("");
			lines.push("Set with /theme <name> (applies live in the TUI).");
			return { content: lines.join("\n") };
		}

		if (saveThemeName(name)) {
			return {
				content: `Theme set to ${name} (persisted; applies live in the TUI).`,
			};
		}
		return {
			content: `Unknown theme "${name}". Use /theme to see available themes.`,
			isError: true,
		};
	},
};
