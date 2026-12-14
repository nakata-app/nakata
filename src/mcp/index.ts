// MCP subsystem entry point.

export { McpManager } from "./manager.ts";
export { McpClient } from "./client.ts";
export { loadMcpServers, applyMcpLazyOverride } from "./config.ts";
export type {
	McpServerConfig,
	McpToolDef,
	McpResource,
	McpToolResult,
} from "./types.ts";
