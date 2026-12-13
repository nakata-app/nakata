import type { PromptCommand } from "../types.ts";

// /mcp-check — MCP best practice validator. Analyzes the current MCP server
// configuration and tool definitions. Adapted from the Anthropic MCP best
// practice pattern.
//
// /mcp-check          → check all MCP servers
// /mcp-check <server> → check a specific server

export const mcpCheckCommand: PromptCommand = {
	type: "prompt",
	name: "mcp-check",
	description:
		"Validate MCP server configuration and tool definitions against best practices.",
	async execute(input, ctx) {
		const serverName = input.args.join(" ").trim();

		return {
			prompt: [
				"You are an MCP (Model Context Protocol) best practice validator.",
				"",
				serverName
					? `Target server: ${serverName}`
					: "Target: all configured MCP servers",
				"",
				"## Steps",
				"",
				"1. List all configured MCP servers (use ListMcpResources or read settings).",
				"2. For each server, check:",
				"   - Tool descriptions: are they clear, unambiguous, non-overlapping?",
				"   - Tool naming: descriptive, consistent, no abbreviations?",
				"   - Parameter schemas: required vs optional, types, descriptions?",
				"   - Error handling: do tools return structured errors?",
				"   - Resource URIs: are they stable and well-formed?",
				"   - Security: any tools with dangerous side effects (file write, exec)?",
				"   - Token efficiency: are tool descriptions concise (<500 chars)?",
				"   - Overlap: do any tools duplicate built-in tools?",
				"3. Report findings with severity (BLOCKER/WARNING/INFO).",
				"",
				"## Output format",
				"```",
				"MCP CHECK",
				"",
				"Server: <name>",
				"  Tools: <count>",
				"  Resources: <count>",
				"",
				"Findings:",
				"1. [SEVERITY] <tool/resource> — <issue> → <fix>",
				"2. ...",
				"",
				"Summary: <X blockers, Y warnings, Z info>",
				"```",
				"",
				"If no MCP servers are configured, say so honestly.",
				"Do not fabricate issues. Clean configuration is a valid verdict.",
			].join("\n"),
			additionalContext: `cwd: ${ctx.cwd}, model: ${ctx.model}`,
		};
	},
};
