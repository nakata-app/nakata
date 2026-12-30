// McpManager, owns every configured MCP server connection. It starts them in
// parallel (a server that fails to start is logged and skipped, never fatal),
// bridges each server's tools into Svelka's Tool shape (namespaced
// `mcp__<server>__<tool>`), and aggregates resources for the two resource tools.
// shutdown() kills every child process.

import { progressLineForwarder } from "../memory/mnemonics-progress.ts";
import type { PromptCommand } from "../commands/types.ts";
import type { Tool, ToolContext, ToolResultData } from "../tools/types.ts";
import { McpClient } from "./client.ts";
import { NativeWireClient, usesNativeWire } from "./wire-native.ts";
import { loadMcpServers } from "./config.ts";
import { wrapUntrustedContent } from "../agent/input-guard.ts";
import { resolveMcpSecurityMode, type McpSecurityMode, type McpIsolationHooks } from "./security-proxy.ts";
import type {
	McpContentBlock,
	McpPromptDef,
	McpPromptMessage,
	McpResource,
	McpServerConfig,
} from "./types.ts";

/** Flatten MCP content blocks to a single string for the model. */
function flattenContent(blocks: McpContentBlock[] | string | undefined): string {
	// MCP servers may return `content` as a plain string; guard against
	// non-array values so strings are not iterated character-by-character.
	if (typeof blocks === "string") return blocks;
	if (!Array.isArray(blocks) || blocks.length === 0) return "";
	const parts: string[] = [];
	for (const b of blocks) {
		if (typeof b === "string") {
			// Wrapped by flattenPromptMessages when a server sends a bare string
			// content block; keep it instead of dropping it as a non-object.
			parts.push(b);
		} else if (typeof b.text === "string") parts.push(b.text);
		else if (b.type === "resource" && typeof b.uri === "string")
			parts.push(`[resource ${b.uri}]`);
		else if (b.type) parts.push(`[${b.type} content]`);
	}
	return parts.join("\n");
}

/** Flatten the messages of a rendered prompt (prompts/get) into one string. */
function flattenPromptMessages(messages: McpPromptMessage[] | undefined): string {
	if (!messages || messages.length === 0) return "";
	const parts: string[] = [];
	for (const m of messages) {
		const blocks: McpContentBlock[] | string | undefined = Array.isArray(m.content)
			? m.content
			: m.content
				? [m.content]
				: [];
		const text = flattenContent(blocks);
		if (text) parts.push(text);
	}
	return parts.join("\n\n");
}

const MCP_CONCURRENCY = 8;

async function mapWithConcurrency<T, R>(
	items: readonly T[],
	concurrency: number,
	fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	if (items.length === 0) return [];
	const results = new Array<R>(items.length);
	let nextIndex = 0;
	const workerCount = Math.min(Math.max(1, concurrency), items.length);
	const workers = Array.from({ length: workerCount }, async () => {
		while (nextIndex < items.length) {
			const idx = nextIndex++;
			results[idx] = await fn(items[idx]!, idx);
		}
	});
	await Promise.all(workers);
	return results;
}

export class McpManager {
	private readonly clients: McpClient[] = [];
	private readonly tools: Tool[] = [];
	private readonly prompts: { client: McpClient; def: McpPromptDef }[] = [];
	/** Configured but not yet connected (lazy). enableServer() moves them here→clients. */
	private readonly deferred: McpServerConfig[] = [];
	private readonly connecting = new Map<string, Promise<{ ok: boolean; message: string; tools: Tool[] }>>();
	private started = false;
	private log: (msg: string) => void = () => {};

	private readonly securityMode: McpSecurityMode;
	constructor(private readonly cwd: string, private readonly options: { securityMode?: McpSecurityMode; isolation?: McpIsolationHooks } = {}) {
		this.securityMode = options.securityMode ?? resolveMcpSecurityMode();
	}

	/**
	 * Discover configured servers. Eager servers connect now; lazy ones stay in
	 * deferredServers() until enableServer(name) is called (typically via EnableMcp).
	 */
	async start(
		log: (msg: string) => void = () => {},
		options: { forceLazy?: boolean } = {},
	): Promise<void> {
		if (this.started) return;
		this.started = true;
		this.log = log;
		const configs = loadMcpServers(this.cwd);
		if (configs.length === 0) return;

		const eager: McpServerConfig[] = [];
		for (const cfg of configs) {
			if (!usesNativeWire(cfg) && (cfg.lazy || options.forceLazy)) {
				this.deferred.push(cfg);
			} else {
				eager.push(cfg);
			}
		}
		// One summary line for deferred servers (was N spam lines of "deferred…").
		// Detail only when SVELKA_MCP_VERBOSE=1.
		const verbose =
			(process.env.SVELKA_MCP_VERBOSE ?? "").trim() === "1" ||
			(process.env.SVELKA_MCP_VERBOSE ?? "").trim().toLowerCase() === "true";
		if (this.deferred.length > 0) {
			const names = this.deferred.map((c) => c.name);
			log(
				`[mcp] ${this.deferred.length} deferred (EnableMcp): ${names.join(", ")}`,
			);
			if (verbose) {
				for (const cfg of this.deferred) {
					log(
						`[mcp]   · ${cfg.name}` +
							(cfg.tools !== undefined
								? ` (allowlist ${cfg.tools.length})`
								: ""),
					);
				}
			}
		}
		if (eager.length > 0) {
			log(
				`[mcp] connecting ${eager.length} eager: ${eager.map((c) => c.name).join(", ")}`,
			);
		}

		await Promise.all(eager.map((cfg) => this.connectOne(cfg)));
	}

	/** Connect one server config, bridge tools/prompts, log. Shared by start+enable. */
	private async connectOne(cfg: McpServerConfig): Promise<Tool[]> {
		const log = this.log;
		const nativeWire = usesNativeWire(cfg);
		// Native Wire runs in-process; external stdio MCP servers use Pipelock.
		// Missing Pipelock/policy is fail-closed; there is no direct-spawn fallback.
		const client = nativeWire
			? new NativeWireClient(cfg, {}, this.options.isolation)
			: new McpClient(cfg, undefined, { securityMode: this.securityMode, isolation: this.options.isolation });
		const newTools: Tool[] = [];
		try {
			await client.start();
			if (!nativeWire) log("[blue-team] MCP '" + cfg.name + "' protected by Pipelock (" + this.securityMode + ")");
		} catch (err) {
			const why = err instanceof Error ? err.message : String(err);
			// Keep one short line; dump stderr tail only when verbose (token/auth
			// failures used to print multi-line wall of stack on every boot).
			const verbose =
				(process.env.SVELKA_MCP_VERBOSE ?? "").trim() === "1" ||
				(process.env.SVELKA_MCP_VERBOSE ?? "").trim().toLowerCase() === "true";
			const oneLine = why.replace(/\s+/g, " ").trim().slice(0, 160);
			log(`[mcp] '${cfg.name}' failed: ${oneLine}`);
			if (verbose && client.lastStderr?.trim()) {
				log(
					`[mcp]   stderr: ${client.lastStderr.trim().replace(/\s+/g, " ").slice(0, 240)}`,
				);
			}
			client.close();
			return newTools;
		}
		this.clients.push(client);
		try {
			const defs = await client.listTools();
			// Apply the optional per-server tool allowlist: when set, only the
			// named tools are bridged so the model isn't billed for a server's
			// whole catalogue. Absent → expose all (unchanged).
			const selected =
				cfg.tools !== undefined
					? defs.filter((d) => cfg.tools?.includes(d.name))
					: defs;
			for (const def of selected) {
				const bridged = this.bridge(
					client,
					def.name,
					def.description,
					def.inputSchema,
					// Server's own hint, or a reviewed server-wide declaration from
					// .mcp.json (most servers publish no hint at all).
					def.annotations?.readOnlyHint === true || cfg.readOnly === true,
				);
				this.tools.push(bridged);
				newTools.push(bridged);
			}
			log(
				cfg.tools !== undefined
					? `[mcp] '${cfg.name}' connected (${selected.length}/${defs.length} tools, allowlist)`
					: `[mcp] '${cfg.name}' connected (${defs.length} tools)`,
			);
		} catch (err) {
			const why = err instanceof Error ? err.message : String(err);
			log(`[mcp] '${cfg.name}' tools/list failed: ${why}`);
			if (this.options.isolation?.pins) {
				client.close();
				this.clients.splice(this.clients.indexOf(client), 1);
				return newTools;
			}
		}
		// Prompts are optional, a server without the capability rejects
		// prompts/list, which is non-fatal (just no prompt commands).
		try {
			const pdefs = await client.listPrompts();
			for (const def of pdefs) this.prompts.push({ client, def });
			if (pdefs.length > 0)
				log(`[mcp] '${cfg.name}' exposes ${pdefs.length} prompt(s)`);
		} catch {
			/* server has no prompts capability */
		}
		return newTools;
	}

	/** Names of servers configured as lazy and not yet connected. */
	deferredServerNames(): string[] {
		return this.deferred.map((c) => c.name);
	}

	/** Connected + deferred servers, in the shape getSystemPrompt() takes. */
	promptConnections(): { type: "connected" | "pending"; name: string }[] {
		return [
			...this.serverNames().map((name) => ({ type: "connected" as const, name })),
			...this.deferredServerNames().map((name) => ({ type: "pending" as const, name })),
		];
	}

	/** Connect every deferred server (used by /mcp test diagnostics). */
	async enableAllDeferred(): Promise<void> {
		const names = this.deferredServerNames();
		await mapWithConcurrency(names, MCP_CONCURRENCY, (name) => this.enableServer(name));
	}

	/**
	 * Connect a previously deferred server. Returns newly bridged tools (caller
	 * should register them into the ToolRegistry). Idempotent if already connected.
	 */
	async enableServer(
		name: string,
	): Promise<{ ok: boolean; message: string; tools: Tool[] }> {
		const trimmed = name.trim();
		if (!trimmed) {
			const pending = this.deferredServerNames();
			return {
				ok: false,
				message:
					pending.length === 0
						? "No deferred MCP servers. Pass a server name to EnableMcp."
						: `Deferred MCP servers (not connected yet): ${pending.join(", ")}. Pass one as server=.`,
				tools: [],
			};
		}
		if (this.clients.some((c) => c.name === trimmed)) {
			return {
				ok: true,
				message: `MCP server '${trimmed}' is already connected.`,
				tools: [],
			};
		}
		const inFlight = this.connecting.get(trimmed);
		if (inFlight) return inFlight;
		const idx = this.deferred.findIndex((c) => c.name === trimmed);
		if (idx < 0) {
			const pending = this.deferredServerNames();
			const connected = this.serverNames();
			return {
				ok: false,
				message:
					`Unknown deferred MCP server '${trimmed}'.` +
					(pending.length ? ` Deferred: ${pending.join(", ")}.` : " No deferred servers.") +
					(connected.length ? ` Connected: ${connected.join(", ")}.` : ""),
				tools: [],
			};
		}
		const cfg = this.deferred.splice(idx, 1)[0]!;
		const task = (async () => {
			try {
				const tools = await this.connectOne(cfg);
				if (!this.clients.some((c) => c.name === trimmed)) {
					// connect failed; put config back so the model can retry
					this.deferred.push(cfg);
					return {
						ok: false,
						message: `Failed to connect MCP server '${trimmed}'. See stderr mcp log.`,
						tools: [],
					};
				}
				const toolNames = tools.map((t) => t.name);
				return {
					ok: true,
					message:
						`Connected MCP server '${trimmed}'` +
						(toolNames.length
							? ` (${toolNames.length} tools). Tools are available on the next turn: ${toolNames.slice(0, 12).join(", ")}${toolNames.length > 12 ? ", …" : ""}.`
							: " (0 tools bridged)."),
					tools,
				};
			} finally {
				this.connecting.delete(trimmed);
			}
		})();
		this.connecting.set(trimmed, task);
		return task;
	}

	/** Wrap one remote MCP tool as a Svelka Tool. */
	private bridge(
		client: McpClient,
		remoteName: string,
		description: string | undefined,
		inputSchema: Record<string, unknown> | undefined,
		readOnlyHint = false,
	): Tool {
		return {
			name: `mcp__${client.name}__${remoteName}`,
			description: description ?? `MCP tool '${remoteName}' from '${client.name}'.`,
			inputSchema: inputSchema ?? { type: "object", additionalProperties: true },
			// Trust the server's own readOnlyHint (MCP spec) when it claims a tool
			// only reads. Without this every MCP tool was write-grade, so a plain
			// lookup asked for approval and, with no human attached, simply failed:
			// observed live 2026-07-25, `mcp__mevzuat__search_mevzuat` was refused
			// and the model fell back to answering from memory, which is the exact
			// failure the source-first rule exists to prevent.
			// Absent or false still means "may write", so the cautious case is the
			// default and a server has to opt in to the lighter treatment.
			readOnly: readOnlyHint === true,
			async execute(
				input: Record<string, unknown>,
				ctx: ToolContext,
			): Promise<ToolResultData> {
				try {
					const res = await client.callTool(
						remoteName,
						input,
						ctx.onPartial ? progressLineForwarder(ctx.onPartial) : undefined,
					);
					const text = flattenContent(res.content);
					return {
						content: text || "(no content)",
						isError: res.isError === true,
					};
				} catch (err) {
					return {
						content: `MCP tool error: ${err instanceof Error ? err.message : String(err)}`,
						isError: true,
					};
				}
			},
		};
	}

	/** The bridged tools to register into the ToolRegistry. */
	bridgedTools(): Tool[] {
		// Dedup by tool name: a server returning duplicate tool names (or two server
		// configs colliding after the mcp__<server>__ prefix) would otherwise crash
		// startup, registry.register() throws on a duplicate name and the registration
		// loop in headless/tui does not catch it. First definition wins.
		const seen = new Set<string>();
		return this.tools.filter((t) => {
			if (seen.has(t.name)) return false;
			seen.add(t.name);
			return true;
		});
	}

	private clientByName(name: string): McpClient | undefined {
		return this.clients.find((c) => c.name === name);
	}

	/** List resources across all servers, or one server if `server` is given. */
	async listResources(
		server?: string,
	): Promise<{ server: string; resources: McpResource[] }[]> {
		const targets = server
			? this.clients.filter((c) => c.name === server)
			: this.clients;
		return mapWithConcurrency(targets, MCP_CONCURRENCY, async (c) => {
			try {
				return { server: c.name, resources: await c.listResources() };
			} catch {
				return { server: c.name, resources: [] };
			}
		});
	}

	/** Read one resource from a named server. */
	async readResource(
		server: string,
		uri: string,
	): Promise<{ ok: boolean; content: string }> {
		const c = this.clientByName(server);
		if (!c) {
			const names = this.clients.map((x) => x.name).join(", ") || "none";
			return { ok: false, content: `Unknown MCP server '${server}'. Connected: ${names}.` };
		}
		try {
			const res = await c.readResource(uri);
			return { ok: true, content: flattenContent(res.contents) || "(empty resource)" };
		} catch (err) {
			return {
				ok: false,
				content: `MCP read error: ${err instanceof Error ? err.message : String(err)}`,
			};
		}
	}

	/** Names of connected servers (for diagnostics / tool errors). */
	serverNames(): string[] {
		return this.clients.map((c) => c.name);
	}

	/** Per-server usage instructions (only servers that returned any). */
	instructions(): { server: string; text: string }[] {
		return this.clients.flatMap((client) =>
			client.instructions
				? [{ server: client.name, text: wrapUntrustedContent(client.instructions, "mcp-instructions:" + client.name) }]
				: [],
		);
	}

	/**
	 * MCP prompts exposed as Svelka slash commands (`/mcp__<server>__<prompt>`).
	 * On invocation each renders via prompts/get and expands into the user turn.
	 * Positional slash args map onto the prompt's declared arguments, in order.
	 */
	promptCommands(): PromptCommand[] {
		// The command name must be a typeable slash token (parser allows
		// [A-Za-z][\w-]*). A prompt/server name with a dot/space/non-ASCII would
		// register a phantom that can never be invoked, so skip it.
		const TYPEABLE = /^[A-Za-z][A-Za-z0-9_-]*$/;
		const out: PromptCommand[] = [];
		for (const { client, def } of this.prompts) {
			const cmdName = `mcp__${client.name}__${def.name}`;
			if (!TYPEABLE.test(cmdName)) continue;
			const declared = def.arguments ?? [];
			const argNames = declared.map((a) => a.name);
			const hint = argNames.length > 0 ? ` (args: ${argNames.join(" ")})` : "";
			out.push({
				type: "prompt",
				name: cmdName,
				description:
					(def.description ?? `MCP prompt '${def.name}' from '${client.name}'`) + hint,
				// Failures THROW so dispatchCommand surfaces them to the USER as a
				// local error (printed, model NOT called), never inject a render
				// error or a half-filled prompt into the model's turn.
				async execute(input) {
					const args: Record<string, string> = {};
					const missing: string[] = [];
					declared.forEach((a, i) => {
						const v = input.args[i];
						if (v !== undefined) args[a.name] = v;
						else if (a.required) missing.push(a.name);
					});
					if (missing.length > 0) {
						throw new Error(
							`missing required argument(s): ${missing.join(", ")}, usage: /${cmdName} ${argNames.join(" ")}`,
						);
					}
					const res = await client.getPrompt(def.name, args);
					const text = flattenPromptMessages(res.messages);
					if (!text) throw new Error(`prompt '${def.name}' rendered no content`);
					return { prompt: wrapUntrustedContent(text, "mcp-prompt:" + client.name + "/" + def.name) };
				},
			});
		}
		return out;
	}

	/** Kill every child process. Idempotent. */
	shutdown(): void {
		for (const c of this.clients) c.close();
	}
}
