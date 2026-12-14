// Svelka slash-command contracts. Three kinds:
//   - prompt : expands to a user message the model then processes.
//   - local  : runs in the CLI, returns text directly, never hits the model.
//   - jsx    : TUI-only; in headless it returns a truthful "interactive only" note.
//
// Commands are SEPARATE from tools. The model invokes them via the SlashCommand
// tool (allowlisted); the user invokes them by typing "/name ..." in a prompt.
// Detection + dispatch happen at the CLI boundary (headless.ts), NEVER in the
// engine, invariant preserved.

import type { PermissionConfig } from "../permission/types.ts";

export type CommandType = "prompt" | "local" | "jsx";

/** Where a command came from, used by /help to group sections.
 *  - builtin : shipped with Svelka
 *  - user    : user-defined /<name>.md in .svelka/commands
 *  - mcp     : MCP server prompt exposed as /mcp__<server>__<prompt> */
export type CommandSource = "builtin" | "user" | "mcp";

/** Parsed arguments handed to a command. */
export interface CommandInput {
	/** Whitespace-split arguments after the command name. */
	args: string[];
	/** The full command line as typed (e.g. "/model gpt-4o"). */
	raw: string;
}

/** Read-only snapshot of session state a command may inspect. */
export interface CommandContext {
	cwd: string;
	sessionId: string;
	sessionPath: string;
	model: string;
	/** The merged settings object (from the cascade). */
	settings: Record<string, unknown>;
	/** Registered tool names (for /help, /status). */
	toolNames: string[];
	/** Metadata of every registered command (for /help). */
	commands: { name: string; description: string; type: CommandType; source?: CommandSource }[];
	/** Effective permission config for this run (settings + CLI flags + env mode),
	 * so /permissions reflects what is actually in force, not just the settings file. */
	permissions?: PermissionConfig;
	/** Optional live-progress channel for long-running local commands (e.g.
	 * /cothink's benchmark matrix). When set, the command may emit short status
	 * lines as it works so the UI is not frozen until the whole run finishes.
	 * Absent in headless/tests; commands must treat it as best-effort. */
	onProgress?: (line: string) => void;
}

/** A command that expands into a model prompt. */
export interface PromptCommand {
	type: "prompt";
	name: string;
	description: string;
	execute(
		input: CommandInput,
		ctx: CommandContext,
	): Promise<{ prompt: string; additionalContext?: string; reasoningEffort?: "low" | "medium" | "high" | "xhigh" | "max" | "ultracode" }>;
}

/** A command handled entirely in the CLI (never reaches the model). */
export interface LocalCommand {
	type: "local";
	name: string;
	description: string;
	/**
	 * True if this command only makes sense in an interactive REPL (it mutates
	 * live session/loop state). In headless (-p, a single query) it is honest
	 * about doing nothing rather than faking a state change.
	 */
	interactiveOnly?: boolean;
	execute(
		input: CommandInput,
		ctx: CommandContext,
	): Promise<{ content: string; isExit?: boolean; isError?: boolean }>;
}

/** A TUI-only command; in headless it returns a fallback note. */
export interface LocalJSXCommand {
	type: "jsx";
	name: string;
	description: string;
	execute(
		input: CommandInput,
		ctx: CommandContext,
	): Promise<{ content: string }>;
}

export type Command = PromptCommand | LocalCommand | LocalJSXCommand;
