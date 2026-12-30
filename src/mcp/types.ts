// Minimal JSON-RPC 2.0 + MCP message types, only the surface Svelka uses
// (initialize handshake, tools/list, tools/call, resources/list, resources/read).
// MCP stdio transport carries newline-delimited JSON-RPC 2.0 messages.

export interface JsonRpcRequest {
	jsonrpc: "2.0";
	id: number;
	method: string;
	params?: unknown;
}

export interface JsonRpcNotification {
	jsonrpc: "2.0";
	method: string;
	params?: unknown;
}

export interface JsonRpcError {
	code: number;
	message: string;
	data?: unknown;
}

export interface JsonRpcResponse {
	jsonrpc: "2.0";
	id: number;
	result?: unknown;
	error?: JsonRpcError;
}

/** One configured MCP server (from .mcp.json `mcpServers`). */
export interface McpServerConfig {
	/** All tools on this server only read; they skip write-grade approval. */
	readOnly?: boolean;
	name: string;
	command: string;
	args: string[];
	env: Record<string, string>;
	/** Optional allowlist of remote tool names to expose. When set, ONLY these
	 *  tools are bridged to the model (the rest stay unloaded, off the token bill);
	 *  absent = expose all. Lets a heavy server (e.g. a 100-tool memory MCP) be
	 *  trimmed to the few tools the agent actually calls. */
	tools?: string[];
	/**
	 * When true, the server is NOT started at session start. Its tools stay off
	 * the model's tool list (and token bill) until the model calls EnableMcp with
	 * this server name. Use for heavy catalogues (mnemonics, playwright, …).
	 * Env override: SVELKA_MCP_LAZY=1 forces every server lazy; =0 forces eager.
	 */
	lazy?: boolean;
}

/** A tool as advertised by an MCP server's tools/list. */
export interface McpToolDef {
	name: string;
	description?: string;
	inputSchema?: Record<string, unknown>;
	/**
	 * Behaviour hints the server publishes about its own tool (MCP spec).
	 * `readOnlyHint: true` means the tool does not modify anything, which lets a
	 * search or lookup run without a write-grade approval prompt. Absent or
	 * false is treated as "may write", so the safe case is the default.
	 */
	annotations?: {
		readOnlyHint?: boolean;
		destructiveHint?: boolean;
		idempotentHint?: boolean;
		openWorldHint?: boolean;
	};
}

/** A resource as advertised by an MCP server's resources/list. */
export interface McpResource {
	uri: string;
	name?: string;
	description?: string;
	mimeType?: string;
}

/** A single content block returned by tools/call or resources/read. */
export interface McpContentBlock {
	type?: string;
	text?: string;
	uri?: string;
	mimeType?: string;
	blob?: string;
	[k: string]: unknown;
}

export interface McpToolResult {
	/** Servers may legally answer with a plain string instead of block array. */
	content?: McpContentBlock[] | string;
	isError?: boolean;
	[k: string]: unknown;
}

export interface McpReadResourceResult {
	contents?: McpContentBlock[];
	[k: string]: unknown;
}

/** One declared argument of a prompt (prompts/list). */
export interface McpPromptArg {
	name: string;
	description?: string;
	required?: boolean;
}

/** A prompt as advertised by an MCP server's prompts/list. */
export interface McpPromptDef {
	name: string;
	description?: string;
	arguments?: McpPromptArg[];
}

/** One message in a rendered prompt (prompts/get). */
export interface McpPromptMessage {
	role?: string;
	content?: McpContentBlock | McpContentBlock[];
}

export interface McpGetPromptResult {
	description?: string;
	messages?: McpPromptMessage[];
	[k: string]: unknown;
}
