import { enqueueLine } from "../mcp/stdio-write.ts";
import { frameReader, validRequest } from "../peer-mcp/bridge-validation.ts";
import type { AgentTaskManager, StartAgentTaskInput } from "./task-manager.ts";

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

interface ToolDefinition {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

const TOOLS: ToolDefinition[] = [
	{
		name: "svelka_start_task",
		description: "Start a Nakata agent task asynchronously. Nakata plans and uses its own tools/swarm; the caller receives a task id immediately.",
		inputSchema: {
			type: "object",
			required: ["prompt"],
			properties: {
				prompt: { type: "string" },
				cwd: { type: "string" },
				model: { type: "string" },
				max_time_seconds: { type: "integer", minimum: 1, maximum: 3600 },
				max_turns: { type: "integer", minimum: 1, maximum: 400 },
				lean: { type: "boolean" },
			},
		},
	},
	{
		name: "svelka_get_task",
		description: "Get the current state and final text accumulated for one Nakata task.",
		inputSchema: {
			type: "object",
			required: ["task_id"],
			properties: { task_id: { type: "string" } },
		},
	},
	{
		name: "svelka_follow_task",
		description: "Read structured task events after a cursor. Poll this while a task is running.",
		inputSchema: {
			type: "object",
			required: ["task_id"],
			properties: {
				task_id: { type: "string" },
				after: { type: "integer", minimum: 0 },
				limit: { type: "integer", minimum: 1, maximum: 500 },
			},
		},
	},
	{
		name: "svelka_continue_task",
		description: "Continue a completed Nakata task using its persisted Nakata session.",
		inputSchema: {
			type: "object",
			required: ["task_id", "prompt"],
			properties: {
				task_id: { type: "string" },
				prompt: { type: "string" },
				model: { type: "string" },
				max_time_seconds: { type: "integer", minimum: 1, maximum: 3600 },
				max_turns: { type: "integer", minimum: 1, maximum: 400 },
				lean: { type: "boolean" },
			},
		},
	},
	{
		name: "svelka_cancel_task",
		description: "Cancel a running Nakata task and its process group.",
		inputSchema: {
			type: "object",
			required: ["task_id"],
			properties: { task_id: { type: "string" } },
		},
	},
];

function asString(value: unknown, field: string): string {
	if (typeof value !== "string" || value.length === 0) throw new Error(`${field} is required`);
	return value;
}

function optionalString(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || !value) throw new Error("invalid string argument");
	return value;
}

function optionalNumber(value: unknown): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new Error("invalid numeric argument");
	return value;
}

function optionalBoolean(value: unknown): boolean | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "boolean") throw new Error("invalid boolean argument");
	return value;
}

function startInput(args: Record<string, unknown>): StartAgentTaskInput {
	return {
		prompt: asString(args.prompt, "prompt"),
		cwd: optionalString(args.cwd),
		model: optionalString(args.model),
		maxTimeSeconds: optionalNumber(args.max_time_seconds),
		maxTurns: optionalNumber(args.max_turns),
		lean: optionalBoolean(args.lean),
	};
}

function content(value: unknown, isError = false): Record<string, unknown> {
	return {
		content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
		...(isError ? { isError: true } : {}),
	};
}
export class AgentMcpServer {
	constructor(private readonly tasks: AgentTaskManager) {}

	private ok(id: JsonRpcRequest["id"], result: unknown): JsonRpcResponse {
		return { jsonrpc: "2.0", id: id ?? null, result };
	}

	private err(id: JsonRpcRequest["id"], code: number, message: string): JsonRpcResponse {
		return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
	}

	async handle(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
		if (!validRequest(req)) return this.err(null, -32600, "invalid request");
		// JSON-RPC 2.0: a request without an id is a notification and MUST NOT
		// receive a response. Previously every method replied with id:null.
		if (req.id === undefined || req.id === null) return null;
		if (req.method === "notifications/initialized") return null;
		if (req.method === "initialize") {
			return this.ok(req.id, {
				protocolVersion: PROTOCOL_VERSION,
				capabilities: { tools: {} },
				serverInfo: { name: "svelka-agent", version: "0.1.0" },
				instructions:
					"Nakata is the autonomous agent runtime. Start a high-level task, then poll/follow it. " +
					"Do not micro-manage filesystem or shell work through this MCP bridge; Nakata owns planning and tool use.",
			});
		}
		if (req.method === "tools/list") return this.ok(req.id, { tools: TOOLS });
		if (req.method !== "tools/call") return this.err(req.id, -32601, `method not found: ${req.method ?? "(none)"}`);

		const name = req.params?.name;
		const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
		if (typeof name !== "string") return this.err(req.id, -32602, "tools/call: missing tool name");

		try {
			switch (name) {
				case "svelka_start_task":
					return this.ok(req.id, content(this.tasks.start(startInput(args))));
				case "svelka_get_task":
					return this.ok(req.id, content(this.tasks.get(asString(args.task_id, "task_id"))));
				case "svelka_follow_task":
					return this.ok(req.id, content(this.tasks.follow(
						asString(args.task_id, "task_id"),
						optionalNumber(args.after) ?? 0,
						optionalNumber(args.limit) ?? 100,
					)));
				case "svelka_continue_task": {
					const taskId = asString(args.task_id, "task_id");
					const input = startInput({ ...args, prompt: asString(args.prompt, "prompt") });
					const { prompt, ...overrides } = input;
					return this.ok(req.id, content(this.tasks.continueTask(taskId, prompt, overrides)));
				}
				case "svelka_cancel_task":
					return this.ok(req.id, content(this.tasks.cancel(asString(args.task_id, "task_id"))));
				default:
					return this.err(req.id, -32601, `unknown Nakata agent tool: ${name}`);
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return this.ok(req.id, content({ error: message }, true));
		}
	}

	async close(): Promise<void> {
		await this.tasks.shutdown();
	}
}

export async function runAgentMcpStdio(
	server: AgentMcpServer,
	input: NodeJS.ReadableStream = process.stdin,
	output: NodeJS.WritableStream = process.stdout,
): Promise<void> {
	const write = (response: JsonRpcResponse): void => {
		enqueueLine(output, `${JSON.stringify(response)}\n`);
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
					void server.handle(req).then((response) => {
						if (response) write(response);
					});
		}, () => write({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "frame too large" } }));
		input.on("data", onData);
		const done = () => { input.removeListener("data", onData); input.removeListener("end", done); input.removeListener("close", done); input.removeListener("error", done); resolveDone(); };
		input.once("end", done);
		input.once("close", done);
		input.once("error", done);
	});
	await server.close();
}
