// Svelka Advisor — inbound MCP server (read-only).
//
// Svelka's src/mcp/* is an MCP *client* only. To let an external consumer
// (ChatGPT in M2) read advisor evidence over the MCP wire, this is a minimal
// inbound JSON-RPC server. It does NOT introduce a second MCP framework: it
// reuses the Tool contract, the ToolRegistry, the advisor read-only tools, and
// the same newline-delimited JSON-RPC framing the existing McpClient speaks
// (protocolVersion 2025-06-18, methods initialize / tools/list / tools/call).
//
// SECURITY: the server is constructed from buildAdvisorReadTools() ONLY, guarded
// by assertAdvisorToolsReadOnly at construction. It NEVER exposes the worker's
// full ToolRegistry. tools/call refuses any name outside the advisor allow-list,
// so shell/write/edit/delete/git/task-completion are unreachable over the wire —
// enforced at the transport layer, proven by the real-wire test.

import { StringDecoder } from "node:string_decoder";
import { enqueueLine } from "../mcp/stdio-write.ts";
import type { Tool, ToolContext } from "../tools/types.ts";
import { assertAdvisorToolsReadOnly } from "./mcp.ts";

const PROTOCOL_VERSION = "2025-06-18";

interface JsonRpcRequest {
	jsonrpc?: string;
	id?: number | string | null;
	method?: string;
	params?: Record<string, unknown>;
}
interface JsonRpcResponse {
	jsonrpc: "2.0";
	id: number | string | null;
	result?: unknown;
	error?: { code: number; message: string };
}

export interface AdvisorMcpServerOptions {
	tools: Tool[];
	/** Minimal ToolContext for read-only tool execution. */
	ctx: ToolContext;
}

/**
 * Transport-agnostic message handler. Given one parsed JSON-RPC request, returns
 * the response object (or null for notifications). This is what the real-wire
 * test drives, and what the stdio loop wraps.
 */
export class AdvisorMcpServer {
	private readonly tools: Map<string, Tool>;
	private readonly ctx: ToolContext;

	constructor(opts: AdvisorMcpServerOptions) {
		// Hard security invariant at construction: only read-only advisor tools.
		assertAdvisorToolsReadOnly(opts.tools);
		this.tools = new Map(opts.tools.map((t) => [t.name, t]));
		this.ctx = opts.ctx;
	}

	private ok(id: JsonRpcRequest["id"], result: unknown): JsonRpcResponse {
		return { jsonrpc: "2.0", id: id ?? null, result };
	}
	private err(id: JsonRpcRequest["id"], code: number, message: string): JsonRpcResponse {
		return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
	}

	/** Handle one request. Returns null for notifications (no id / initialized). */
	async handle(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
		const { method, id } = req;
		if (method === "notifications/initialized") return null;

		switch (method) {
			case "initialize":
				return this.ok(id, {
					protocolVersion: PROTOCOL_VERSION,
					capabilities: { tools: {} },
					serverInfo: { name: "svelka-advisor", version: "0.1.0" },
					instructions:
						"Read-only advisor evidence. Use advisor_get_checkpoint, advisor_get_diff, " +
						"advisor_get_tests, advisor_read_file, advisor_get_events to inspect the worker's " +
						"implementation independently. No mutating operations are available.",
				});

			case "tools/list":
				return this.ok(id, {
					tools: [...this.tools.values()].map((t) => ({
						name: t.name,
						description: t.description,
						inputSchema: t.inputSchema,
					})),
				});

			case "tools/call": {
				const name = req.params?.name as string | undefined;
				const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
				if (typeof name !== "string") {
					return this.err(id, -32602, "tools/call: missing tool name");
				}
				const tool = this.tools.get(name);
				// Transport-layer security: anything not in the advisor allow-list is
				// simply not present here → rejected. Mutating tools can never be hit.
				if (!tool) {
					return this.err(id, -32601, `unknown or forbidden tool: ${name}`);
				}
				try {
					const result = await tool.execute(args, this.ctx);
					return this.ok(id, {
						content: [{ type: "text", text: result.content }],
						...(result.isError && { isError: true }),
					});
				} catch (e) {
					return this.err(id, -32603, `tool execution failed: ${(e as Error).message}`);
				}
			}

			default:
				return this.err(id, -32601, `method not found: ${method ?? "(none)"}`);
		}
	}
}

/**
 * Run the server over a pair of newline-delimited JSON-RPC streams (stdio by
 * default). Reads requests line by line, writes one response line per request.
 * Malformed lines get a parse-error response rather than crashing the transport.
 */
export async function runAdvisorMcpStdio(
	server: AdvisorMcpServer,
	input: NodeJS.ReadableStream = process.stdin,
	output: NodeJS.WritableStream = process.stdout,
): Promise<void> {
	let buffer = "";
	const write = (obj: JsonRpcResponse): void => {
		enqueueLine(output, `${JSON.stringify(obj)}\n`);
	};
	// Decode with StringDecoder so a multi-byte UTF-8 char split across two data
	// chunks is not turned into replacement characters (which corrupt the
	// JSON-RPC frame). Newline framing stays on the decoded text.
	const decoder = new StringDecoder("utf8");
	const consume = (text: string): void => {
		buffer += text;
		let nl: number;
		while ((nl = buffer.indexOf("\n")) !== -1) {
			const line = buffer.slice(0, nl).trim();
			buffer = buffer.slice(nl + 1);
			if (!line) continue;
			let req: JsonRpcRequest;
			try {
				req = JSON.parse(line) as JsonRpcRequest;
			} catch {
				write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
				continue;
			}
			void server.handle(req).then((res) => {
				if (res) write(res);
			});
		}
	};
	await new Promise<void>((resolve) => {
		input.on("data", (chunk: Buffer) => {
			consume(decoder.write(chunk));
		});
		input.on("end", () => {
			consume(decoder.end());
			resolve();
		});
		input.on("close", () => resolve());
	});
}
