// Command registry, mirrors ToolRegistry. Stable insertion order; duplicate
// names are a hard error (fail-loud, like the tool registry).

import type { Command, CommandSource, CommandType } from "./types.ts";

export class CommandRegistry {
	private readonly commands = new Map<string, Command>();
	private readonly sources = new Map<string, CommandSource>();

	/**
	 * Register a command. `source` marks where it came from so /help can group
	 * built-ins vs user-defined (.svelka/commands) vs MCP-prompt commands
	 * (grouped into sections by source). Defaults to "builtin" so the many built-in
	 * register() calls stay one-argument.
	 */
	register(cmd: Command, source: CommandSource = "builtin"): void {
		if (this.commands.has(cmd.name)) {
			throw new Error(`Command '${cmd.name}' is already registered`);
		}
		this.commands.set(cmd.name, cmd);
		this.sources.set(cmd.name, source);
	}

	get(name: string): Command | undefined {
		return this.commands.get(name);
	}

	getSource(name: string): CommandSource {
		return this.sources.get(name) ?? "builtin";
	}

	has(name: string): boolean {
		return this.commands.has(name);
	}

	all(): Command[] {
		return [...this.commands.values()];
	}

	/** Lightweight metadata for /help and for the CommandContext. */
	infos(): { name: string; description: string; type: CommandType; source: CommandSource }[] {
		return this.all().map((c) => ({
			name: c.name,
			description: c.description,
			type: c.type,
			source: this.sources.get(c.name) ?? "builtin",
		}));
	}
}
