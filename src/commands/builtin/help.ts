import type { LocalCommand } from "../types.ts";
import type { CommandSource } from "../types.ts";

export const PICKER_COMMANDS = new Set([
	"model",
	"effort",
	"theme",
	"mouse",
	"subtitle",
	"skills",
	"resume",
	"switch",
	"conversation",
	"r",
]);
export const PANEL_COMMANDS = new Set(["status", "usage", "stats"]);
// Commands whose output is a long, list/panel-style dump. In the TUI these
// render the same as /help: Esc drops the most recent command+output pair from
// the transcript so a tall listing doesn't linger as clutter. Keep this list
// in sync with the dispatcher in src/tui2/shared/index.tsx.
export const DISMISS_ON_ESC_COMMANDS = new Set([
	"help",
	"models",
	"memory",
	"agents",
	"artifacts",
	"mcp",
	"hooks",
	"decisions",
	"permissions",
	"config",
	"status",
	"usage",
	"budget",
	"stats",
	"cost",
	"context",
	"recap",
	"proof",
	"release-notes",
	"diff",
]);

// Core navigation/lifecycle commands surfaced at the very top of /help, mirroring
// the "General" section. Everything else built-in lands under Commands.
export const GENERAL_COMMANDS = new Set([
	"help",
	"model",
	"effort",
	"theme",
	"clear",
	"quit",
	"exit",
]);

// Intro copy and shortcut rows, shared verbatim by both the CLI text output and
// the interactive TUI panel so the two surfaces never drift apart.
export const HELP_INTRO_LINES: string[] = [
	"  Nakata understands your codebase, makes edits with your permission, and",
	"  executes commands, right from your terminal.",
	"",
	"  New here? Run /help <name> to explore commands.",
];

export const HELP_SHORTCUT_LINES: string[] = [
	"  / for commands        ↑/↓ prompt history       Ctrl+P fold thinking",
	"  @ for files           Tab to complete          Ctrl+O expand tools",
	"  Esc×2 clear input     Shift+Tab permission     Ctrl+T full transcript",
	"  Esc×3 interrupt       Ctrl+C clear / quit      Alt+R resume picker",
];

// A single help row. Source-aware: user + mcp commands are grouped under
// "Custom commands" so the built-in surface reads first.
function helpRow(
	name: string,
	description: string,
	source: CommandSource | undefined,
	width = 24,
): string {
	const src = source ?? "builtin";
	const prefix = src === "user" || src === "mcp" ? "  " : "";
	const ui = PANEL_COMMANDS.has(name)
		? "panel"
		: PICKER_COMMANDS.has(name)
			? "picker"
			: "direct";
	return `${prefix}/${name.padEnd(width - prefix.length)} ${ui.padEnd(6)} ${description}`;
}

export const helpCommand: LocalCommand = {
	type: "local",
	name: "help",
	description: "List available slash commands (or describe one: /help <name>).",
	async execute(input, ctx) {
		if (input.args.length > 0) {
			const name = input.args[0]!.replace(/^\//, "");
			const cmd = ctx.commands.find((c) => c.name === name);
			if (!cmd) return { content: `Unknown command: /${name}`, isError: true };
			const ui = PANEL_COMMANDS.has(cmd.name)
				? "panel"
				: PICKER_COMMANDS.has(cmd.name)
					? "picker"
					: "direct";
			return {
				content: `/${cmd.name}: ${cmd.description} [${cmd.type}, ${ui}]`,
			};
		}

		const general = ctx.commands
			.filter((c) => c.source === "builtin" && GENERAL_COMMANDS.has(c.name))
			.sort((a, b) => a.name.localeCompare(b.name))
			.map((c) => helpRow(c.name, c.description, c.source));
		const commands = ctx.commands
			.filter((c) => c.source === "builtin" && !GENERAL_COMMANDS.has(c.name))
			.sort((a, b) => a.name.localeCompare(b.name))
			.map((c) => helpRow(c.name, c.description, c.source));
		const custom = ctx.commands
			.filter((c) => c.source === "user" || c.source === "mcp")
			.sort((a, b) => a.name.localeCompare(b.name))
			.map((c) => helpRow(c.name, c.description, c.source));

		const blocks: string[] = ["Help · General · Commands · Custom commands"];

		blocks.push("");
		blocks.push(...HELP_INTRO_LINES);

		blocks.push("");
		blocks.push("  Shortcuts");
		blocks.push(...HELP_SHORTCUT_LINES);
		blocks.push("");

		blocks.push("  General");
		blocks.push(...(general.length ? general : ["    (none)"]));

		blocks.push("");
		blocks.push("  Commands");
		blocks.push(...(commands.length ? commands : ["    (none)"]));

		blocks.push("");
		blocks.push("  Custom commands");
		if (custom.length) {
			blocks.push(...custom);
		} else {
			blocks.push("    (none)");
		}
		blocks.push("");
		blocks.push(
			"  Browse custom commands: place a /<name>.md in .nakata/commands to add your own; " +
				"MCP servers expose prompts as /mcp__<server>__<prompt>.",
		);

		blocks.push("");
		blocks.push(
			"Performance: restart with \"nakata --lean\" for core tools and on-demand MCP; " +
				"restart without --lean for the full surface.",
		);

		blocks.push("");
		blocks.push("  Esc to cancel help panel");

		return { content: blocks.join("\n") };
	},
};
