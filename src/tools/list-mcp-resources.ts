// ListMcpResources tool, lists resources exposed by connected MCP servers,
// optionally filtered to one server. Read-only. Backed by ctx.listMcpResources
// (wired by the entrypoint); absent context means no MCP servers are connected.

import type { Tool } from "./types.ts";

export const listMcpResourcesTool: Tool = {
	name: "ListMcpResources",
	description:
		"List resources available from connected MCP servers. Optionally pass a " +
		"server name to list only that server's resources.",
	inputSchema: {
		type: "object",
		properties: {
			server: {
				type: "string",
				description: "Optional MCP server name to filter to.",
			},
		},
		additionalProperties: false,
	},
	readOnly: true,
	async execute(input, ctx) {
		if (!ctx.listMcpResources) {
			return {
				content: "ListMcpResources: no MCP servers are connected.",
				isError: true,
			};
		}
		const server = input.server == null ? undefined : String(input.server).trim();
		return ctx.listMcpResources(server || undefined);
	},
};
