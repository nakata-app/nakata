import { parseSlashCommand } from "../commands/parser.ts";
import type { CommandRegistry } from "../commands/registry.ts";

// Local commands whose output enumerates live MCP tools or MCP prompt commands.
// Every other single-shot local command (e.g. /mcp list --json, /cost, /usage,
// /models, /login, /permissions) reads local state directly and can defer eager
// MCP servers without changing its output.
const MCP_SURFACE_LOCAL_COMMANDS = new Set([
	"status",
	"doctor",
	"help",
	"context",
]);

export function shouldDeferMcpForLocalCommand(
	prompt: string,
	hasStreamInput: boolean,
	commandRegistry: Pick<CommandRegistry, "get">,
): boolean {
	if (hasStreamInput) return false;
	const parsed = parseSlashCommand(prompt);
	if (!parsed) return false;
	const cmd = commandRegistry.get(parsed.name);
	if (!cmd) return false;
	if (cmd.type !== "local" && cmd.type !== "jsx") return false;
	return !MCP_SURFACE_LOCAL_COMMANDS.has(cmd.name);
}
