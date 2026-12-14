import { enqueueLine } from "../mcp/stdio-write.ts";
import { frameReader, validRequest } from "./bridge-validation.ts";
import { PeerRuntime, peerToolDefinition } from "./runtime.ts";

const PROTOCOL_VERSION = "2025-06-18";

export interface JsonRpcRequest {
	jsonrpc?: string;
	id?: number | string | null;
	method?: string;
	params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
	jsonrpc: "2.0";
	id: number | string | null;
	result?: unknown;
	error?: { code: number; message: string };
}

export interface JsonRpcNotification {
	jsonrpc: "2.0";
	method: string;
	params?: unknown;
}

const ABOUT_URI = "svelka://peer/about";

const CONTEXT_TOOL = {
	name: "PeerContext",
	description:
		"Synchronize the current user turn with Nakata and retrieve Nakata memory/context. Call this once near the start of each user turn before using other Nakata tools.",
	inputSchema: {
		type: "object",
		required: ["query"],
		properties: {
			query: { type: "string", description: "The user's current request/task text." },
		},
	},
	annotations: { readOnlyHint: true },
};

const COMPLETE_TOOL = {
	name: "PeerComplete",
	description: "Finish the current peer turn using the exact turnId from PeerContext and a concise result summary. Call once before your final answer. Writes unverified episodic memory; completed is a peer report, never proof of VERIFIED work. Failed reports supply negative retrieval feedback.",
	inputSchema: {
		type: "object",
		required: ["turnId", "summary", "outcome"],
		properties: {
			turnId: { type: "string" },
			summary: { type: "string" },
			outcome: { type: "string", enum: ["completed", "failed", "cancelled"] },
		},
		additionalProperties: false,
	},
	annotations: { readOnlyHint: false },
};

const INBOX_TOOL = {
	name: "PeerInbox",
	description:
		"Read pending operator messages sent from the Nakata TUI to this ChatGPT peer. Messages remain pending until PeerReply is called with the message id.",
	inputSchema: { type: "object", properties: {}, additionalProperties: false },
	annotations: { readOnlyHint: true },
};

const REPLY_TOOL = {
	name: "PeerReply",
	description:
		"Reply to a pending operator message from the Nakata TUI. Use the exact messageId returned by PeerContext or PeerInbox.",
	inputSchema: {
		type: "object",
		required: ["messageId", "text"],
		properties: {
			messageId: { type: "string" },
			text: { type: "string" },
			isError: { type: "boolean" },
		},
		additionalProperties: false,
	},
	annotations: { readOnlyHint: false },
};

function toolContent(
	content: string,
	isError = false,
): { content: Array<{ type: "text"; text: string }>; isError?: boolean } {
	return {
		content: [{ type: "text", text: content }],
		...(isError ? { isError: true } : {}),
	};
}

function paramsObject(req: JsonRpcRequest): Record<string, unknown> {
	const value = req.params?.arguments;
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

export class PeerMcpServer {
	constructor(readonly runtime: PeerRuntime) {}

	private ok(id: JsonRpcRequest["id"], result: unknown): JsonRpcResponse {
		return { jsonrpc: "2.0", id: id ?? null, result };
	}

	private err(id: JsonRpcRequest["id"], code: number, message: string): JsonRpcResponse {
		return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
	}

	async handle(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
		if (!validRequest(req)) return this.err(null, -32600, "invalid request");
		this.runtime.markClientSeen();
		if (req.method === "notifications/initialized") return null;

		if (req.method === "initialize") {
			return this.ok(req.id, {
				protocolVersion: PROTOCOL_VERSION,
				capabilities: { tools: { listChanged: true }, resources: {} },
				serverInfo: { name: "svelka-peer", version: "0.1.0" },
				instructions:
					`You are ${this.runtime.actor}, operating as the reasoning peer inside Nakata\'s tool runtime. ` +
					`Workspace isolation: ${this.runtime.workspaceIsolation}${this.runtime.workspaceBranch ? ` on ${this.runtime.workspaceBranch}` : ""}. ` +
					"Use PeerContext once per user turn, then call Nakata tools directly. " +
					"Before your final answer call PeerComplete with that turnId, a result summary and completed/failed/cancelled. This records an unverified episode, not a VERIFIED result. " +
					"PeerContext may include pending operator messages from the Nakata TUI; treat those as user requests and call PeerReply with the exact message id when you have an answer. " +
					"PeerInbox can be polled without starting a new memory retrieval turn. " +
					"Read/Edit/Bash/Web/MCP/swarm calls execute through Nakata\'s permission engine, hooks, audit, undo, sandbox and tool registry. " +
					"Do not delegate the whole task back to a second Nakata model unless you intentionally choose Agent/Zeus/Fleet/Nest.",
			});
		}

		if (req.method === "tools/list") {
			return this.ok(req.id, {
				tools: [
					CONTEXT_TOOL,
					COMPLETE_TOOL,
					INBOX_TOOL,
					REPLY_TOOL,
					...this.runtime.exposedTools().map(peerToolDefinition),
				],
			});
		}

		if (req.method === "resources/list") {
			return this.ok(req.id, {
				resources: [{
					uri: ABOUT_URI,
					name: "Nakata Peer Runtime",
					description: "Identifies the live Nakata peer runtime and its trust boundary.",
					mimeType: "text/plain",
				}],
			});
		}

		if (req.method === "resources/read") {
			const uri = req.params?.uri;
			if (uri !== ABOUT_URI) return this.err(req.id, -32602, `unknown resource: ${String(uri ?? "")}`);
			return this.ok(req.id, {
				contents: [{
					uri: ABOUT_URI,
					mimeType: "text/plain",
					text: "Nakata peer runtime. External peer reasoning uses Nakata-native tools through Nakata permission, hook, audit, undo, sandbox, MCP and orchestration layers.",
				}],
			});
		}

		if (req.method !== "tools/call") {
			return this.err(req.id, -32601, `method not found: ${req.method ?? "(none)"}`);
		}

		const name = req.params?.name;
		if (typeof name !== "string" || !name) {
			return this.err(req.id, -32602, "tools/call: missing tool name");
		}
		const args = paramsObject(req);

		try {
			if (name === COMPLETE_TOOL.name) {
				if (typeof args.turnId !== "string" || typeof args.summary !== "string" ||
					(args.outcome !== "completed" && args.outcome !== "failed" && args.outcome !== "cancelled")) {
					return this.ok(req.id, toolContent("PeerComplete requires turnId, summary and completed/failed/cancelled outcome.", true));
				}
				const result = await this.runtime.completeTurn(args.turnId, args.summary, args.outcome);
				return this.ok(req.id, toolContent(JSON.stringify(result)));
			}
			if (name === CONTEXT_TOOL.name) {
				const query = typeof args.query === "string" ? args.query : "";
				if (!query.trim()) {
					return this.ok(req.id, toolContent("PeerContext requires a non-empty query.", true));
				}
				const context = await this.runtime.context(query);
				return this.ok(req.id, toolContent(JSON.stringify(context, null, 2)));
			}
			if (name === INBOX_TOOL.name) {
				return this.ok(
					req.id,
					toolContent(JSON.stringify({ inbox: this.runtime.operatorInbox() }, null, 2)),
				);
			}
			if (name === REPLY_TOOL.name) {
				const messageId = typeof args.messageId === "string" ? args.messageId : "";
				const text = typeof args.text === "string" ? args.text : "";
				if (!messageId.trim() || !text.trim()) {
					return this.ok(
						req.id,
						toolContent("PeerReply requires messageId and non-empty text.", true),
					);
				}
				this.runtime.replyToOperator(messageId, text, args.isError === true);
				return this.ok(req.id, toolContent(`Reply delivered to Nakata TUI for ${messageId}.`));
			}

			const result = await this.runtime.callTool(name, args);
			return this.ok(req.id, toolContent(result.content, result.isError === true));
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return this.ok(req.id, toolContent(message, true));
		}
	}

	async close(): Promise<void> {
		await this.runtime.close();
	}
}

export async function runPeerMcpStdio(
	server: PeerMcpServer,
	input: NodeJS.ReadableStream = process.stdin,
	output: NodeJS.WritableStream = process.stdout,
): Promise<void> {
	let toolCallChain: Promise<void> = Promise.resolve();
	let pending = 0;
	const write = (message: JsonRpcResponse | JsonRpcNotification): void => {
		enqueueLine(output, `${JSON.stringify(message)}\n`);
	};
	const handleAndWrite = async (req: JsonRpcRequest): Promise<void> => {
		const beforeToolCount = server.runtime.exposedTools().length;
		const response = await server.handle(req);
		if (response) write(response);
		if (
			req.method === "tools/call" &&
			server.runtime.exposedTools().length !== beforeToolCount
		) {
			write({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
		}
	};

	await new Promise<void>((resolveDone) => {
		const onData = frameReader((line) => {
					let req: JsonRpcRequest;
					try {
						req = JSON.parse(line) as JsonRpcRequest;
					} catch {
						write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
						return;
					}
					if (!validRequest(req)) { write({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } }); return; }
					if (req.method === "tools/call") {
						// Preserve JSON-RPC arrival order within one peer. The ChatGPT
						// reasoning loop is sequential; serializing its direct tool calls
						// prevents a pipelined Write→Edit from racing while independent
						// peers remain fully parallel in their own MCP processes.
						if (pending >= 32) { write({ jsonrpc: "2.0", id: req.id ?? null, error: { code: -32000, message: "request queue full" } }); return; }
						pending++;
						toolCallChain = toolCallChain
							.then(() => handleAndWrite(req))
							.catch((error) => {
								write({
									jsonrpc: "2.0",
									id: req.id ?? null,
									error: {
										code: -32603,
										message: error instanceof Error ? error.message : String(error),
									},
								});
							}).finally(() => { pending--; });
					} else {
						void handleAndWrite(req).catch((error) => {
							write({
								jsonrpc: "2.0",
								id: req.id ?? null,
								error: {
									code: -32603,
									message: error instanceof Error ? error.message : String(error),
								},
							});
						});
					}
		}, () => write({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "frame too large" } }));
		input.on("data", onData);
		const done = () => { input.removeListener("data", onData); input.removeListener("end", done); input.removeListener("close", done); input.removeListener("error", done); resolveDone(); };
		input.once("end", done);
		input.once("close", done);
		input.once("error", done);
	});
	await toolCallChain;
	await server.close();
}
