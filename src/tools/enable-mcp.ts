// EnableMcp: connect a deferred (lazy) MCP server mid-session. Starting an MCP
// server launches external code and is therefore a mutating/permission-gated
// action even when the server later exposes only read-like tools.
import type { Tool, ToolContext, ToolResultData } from "./types.ts";

export const enableMcpTool: Tool = {
	name: "EnableMcp",
	description:
		"Connect a deferred MCP server and register its tools for the rest of this session. " +
		"This starts an external server process and therefore requires normal execution permission. " +
		"Pass an empty server name (or omit it) to list deferred servers; after a successful connect, " +
		"the server's mcp__<server>__* tools appear on the next model turn.",
	inputSchema: {
		type: "object",
		properties: {
			server: {
				type: "string",
				description:
					"MCP server name to connect. Empty string lists deferred servers.",
			},
		},
		additionalProperties: false,
	},
	readOnly: false,
	concurrencySafe: false,

	async execute(
		input: Record<string, unknown>,
		ctx: ToolContext,
	): Promise<ToolResultData> {
		if (!ctx.enableMcp) {
			return {
				content:
					"EnableMcp is not wired in this context (no MCP manager). Deferred MCP loading is only available in the main agent session.",
				isError: true,
			};
		}
		const server = typeof input.server === "string" ? input.server : "";
		return ctx.enableMcp(server);
	},
};
