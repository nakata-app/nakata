// Shared shape for the interactive /help panel. The panel is driven by the same
// category sets and copy as the CLI text output (help.ts), so the TUI and the
// command-line transcript never describe different command groups.

import {
	GENERAL_COMMANDS,
	HELP_INTRO_LINES,
	HELP_SHORTCUT_LINES,
	PANEL_COMMANDS,
	PICKER_COMMANDS,
} from "../../commands/builtin/help.ts";
import type { CommandSource } from "../../commands/types.ts";

export interface HelpPanelCommand {
	name: string;
	ui: "direct" | "picker" | "panel";
	source: CommandSource;
	description: string;
}

export interface HelpSection {
	id: string;
	label: string;
	commands: HelpPanelCommand[];
}

export interface HelpPanelData {
	intro: string[];
	shortcuts: string[];
	sections: HelpSection[];
	resolve: () => void;
}

// Tab count in the TUI panel: the "Help" intro tab plus one tab per section
// (General, Commands, Custom commands). Kept in lockstep with HelpTabIndex in
// App.tsx so the tab wrap-around never drifts.
export const HELP_TAB_COUNT = 4;

// Windowed list sizing for a help section: keeps the highlighted row centred
// within the visible window so ↑/↓ never walk the highlight off-screen. The
// reserved chrome (panel border, tab bar, footer, and the composer/tip/
// statusline that share the viewport below) is folded into the visible-row
// budget so the panel never overflows the terminal and leaves diff-render
// leftovers, the same failure mode the model picker's computePickerWindow
// guards against.
export function computeHelpWindow(
	rows: number | undefined,
	length: number,
	selectedIndex: number,
): { start: number; end: number } {
	const n = length;
	if (n <= 0) return { start: 0, end: 0 };
	const sel = Math.max(0, Math.min(selectedIndex, n - 1));
	const visible = Math.max(4, (rows ?? 24) - 12);
	const start = Math.max(0, Math.min(sel - Math.floor(visible / 2), n - visible));
	const end = Math.min(n, start + visible);
	return { start, end };
}

function uiFor(name: string): HelpPanelCommand["ui"] {
	return PANEL_COMMANDS.has(name)
		? "panel"
		: PICKER_COMMANDS.has(name)
			? "picker"
			: "direct";
}

function toRow(c: {
	name: string;
	description: string;
	source?: CommandSource;
}): HelpPanelCommand {
	return {
		name: c.name,
		ui: uiFor(c.name),
		source: c.source ?? "builtin",
		description: c.description,
	};
}

export function buildHelpPanelData(commands: readonly {
	name: string;
	description: string;
	source?: CommandSource;
}[]): Pick<HelpPanelData, "intro" | "shortcuts" | "sections"> {
	const byName = (a: { name: string }, b: { name: string }): number =>
		a.name.localeCompare(b.name);

	const general = commands
		.filter((c) => c.source === "builtin" && GENERAL_COMMANDS.has(c.name))
		.sort(byName)
		.map(toRow);
	const builtin = commands
		.filter((c) => c.source === "builtin" && !GENERAL_COMMANDS.has(c.name))
		.sort(byName)
		.map(toRow);
	const custom = commands
		.filter((c) => c.source === "user" || c.source === "mcp")
		.sort(byName)
		.map(toRow);

	return {
		intro: HELP_INTRO_LINES,
		shortcuts: HELP_SHORTCUT_LINES,
		sections: [
			{ id: "general", label: "General", commands: general },
			{ id: "commands", label: "Commands", commands: builtin },
			{ id: "custom", label: "Custom commands", commands: custom },
		],
	};
}