// ReadMcpResource tool, reads one resource (by URI) from a named MCP server.
// Read-only. Backed by ctx.readMcpResource (wired by the entrypoint); absent
// context means no MCP servers are connected.

import type { Tool } from "./types.ts";

export const readMcpResourceTool: Tool = {
	name: "ReadMcpResource",
	description:
		"Read a resource from a connected MCP server. Provide the server name and " +
		"the resource URI (as listed by ListMcpResources).",
	inputSchema: {
		type: "object",
		properties: {
			server: { type: "string", description: "The MCP server name." },
			uri: { type: "string", description: "The resource URI to read." },
		},
		required: ["server", "uri"],
		additionalProperties: false,
	},
	readOnly: true,
	async execute(input, ctx) {
		if (!ctx.readMcpResource) {
			return {
				content: "ReadMcpResource: no MCP servers are connected.",
				isError: true,
			};
		}
		const server = String(input.server ?? "").trim();
		const uri = String(input.uri ?? "").trim();
		if (!server || !uri) {
			return {
				content: "ReadMcpResource: both 'server' and 'uri' are required.",
				isError: true,
			};
		}
		return ctx.readMcpResource(server, uri);
	},
};
