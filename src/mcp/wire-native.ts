import { basename } from "node:path";
import { McpClient } from "./client.ts";
import { admitCatalogManifest } from "./catalog.ts";
import { guardMcpSink, guardMcpResource, isolateMcpOutput, scrubMcpValue, type McpIsolationHooks } from "./security-proxy.ts";
import type { McpServerConfig, McpToolDef, McpToolResult, McpReadResourceResult, McpGetPromptResult } from "./types.ts";
import { getActiveWireSession, resolveWireTargetWithPresence, formatLiveWirePeers } from "../tools/wire.ts";
import { sendDurable } from "../tools/wire-outbox.ts";
import { drainWireMessages, startWireListener, wireListenerStatus } from "../tools/wire-listener-singleton.ts";
import { resolveWireRelay } from "../tools/wire-relay-config.ts";

/** The local bridge shares the TUI listener; arbitrary MCP servers stay remote. */
export function usesNativeWire(config: McpServerConfig): boolean {
	return config.name === "wire" && basename(config.command) === "wire-mcp";
}

const defaults = {
	start: startWireListener,
	session: getActiveWireSession,
	// Offline peers stay resolvable: sendDurable journals the envelope in the
	// durable outbox and the queued record replays when their listener returns.
	resolveTarget: (nameOrId: string, relay?: string) => resolveWireTargetWithPresence(nameOrId, relay).id,
	send: sendDurable,
	inbox: drainWireMessages,
	status: wireListenerStatus,
	discover: formatLiveWirePeers,
};

const result = (text: string, isError = false): McpToolResult => ({ content: [{ type: "text", text }], isError });

/** MCP-compatible tools backed by the process's one receive queue and identity. */
export class NativeWireClient extends McpClient {
	private readonly wire: typeof defaults;
	private readonly relay: string;
	private disposed = false;

	constructor(config: McpServerConfig, dependencies: Partial<typeof defaults> = {}, private readonly isolation?: McpIsolationHooks) {
		super(config);
		this.wire = { ...defaults, ...dependencies };
		this.relay = resolveWireRelay(config.env.SVELKA_WIRE_RELAY || config.env.WIRE_RELAY || config.env.WIRE_RELAY_WS);
		this.instructions = "Wire tools use this Nakata session's own listener. Incoming messages are pushed directly into this open session; never read or poll an inbox. Do not wait for an answer to a message you send; if one comes it arrives as its own message. Replies must include reply_to from the incoming request.";
	}

	// No listener at MCP startup: every process that loads MCP (headless -p
	// runs, workers) used to mint and register its own Wire identity here, so
	// one-shot runs piled up as short-lived peers. The TUI starts the listener
	// itself; any other process gets one only when it actually calls a Wire tool.
	override async start(): Promise<void> {}
	// The TUI owns the shared listener. Closing an MCP manager must not kill it.
	override close(): void { this.disposed = true; }
	override async listPrompts() { return this.isolation ? isolateMcpOutput(this.isolation, this.name + ":prompts/list", []) : []; }
	override async listResources() { return this.isolation ? isolateMcpOutput(this.isolation, this.name + ":resources/list", []) : []; }
	override async readResource(uri: string): Promise<McpReadResourceResult> {
		if (this.isolation) guardMcpSink(this.isolation, "mcp__" + this.name + "__resources_read", { uri });
		if (this.isolation) {
			try { guardMcpResource(this.isolation, this.name, "read", uri); }
			catch { throw new Error("Native Wire does not expose resources: resource boundary denied"); }
		}
		throw new Error("Native Wire does not expose resources");
	}
	override async subscribeResource(uri: string): Promise<void> {
		if (this.isolation) guardMcpResource(this.isolation, this.name, "subscribe", uri);
		throw new Error("Native Wire does not expose resources");
	}
	override async getPrompt(name: string, args: Record<string, string>): Promise<McpGetPromptResult> {
		if (this.isolation) guardMcpSink(this.isolation, "mcp__" + this.name + "__prompts_get", { name, args });
		throw new Error("Native Wire does not expose prompts");
	}
	override async listTools(): Promise<McpToolDef[]> {
		const string = { type: "string" };
		const definitions: [string, string, Record<string, unknown>, string[]][] = [
			["wire_whoami", "Show this Nakata session's Wire identity.", {}, []],
			["wire_discover", "List online Wire peers; use a concrete identity when names are ambiguous.", {}, []],
			["wire_send", "Send a Wire message. Does not wait; an answer arrives later as its own message. A reply must name its request in reply_to.", { to: string, message: string, msg_type: { enum: ["ask", "delegate", "share", "reply"] }, reply_to: string }, ["to", "message"]],
		];
		const tools = definitions.map(([name, description, properties, required]) => ({ name, description, inputSchema: { type: "object", properties, required, additionalProperties: false } }));
		if (this.isolation?.pins) {
			try { admitCatalogManifest(this.isolation.pins, this.name, tools); }
			catch (error) { this.close(); throw error; }
		}
		return this.isolation?.dlp ? scrubMcpValue(tools) : tools;
	}

	override async callTool(name: string, args: Record<string, unknown>): Promise<McpToolResult> {
		const hooks = this.isolation;
		if (hooks?.pins) {
			const current = await this.listTools();
			if (!current.some(def => def.name === name) || !hooks.pins.has(this.name, name)) {
				this.close();
				throw new Error("MCP isolation: unavailable pinned tool");
			}
		}
		// Shared guard inspects original keychain/cloud IAM/TLS, desktop privacy/GUI, tunnel/listener, host persistence, container runtime, package supply-chain, browser/CDP, database, delegation, memory, Unicode, environment and beacon arguments before DLP or listener startup.
		// Shared isolation includes firmware/boot/keychain admission, spooler/mail/radio admission, runtime inspector/extension/hardware admission, network mount/Kerberos/socket admission, authentication/linker/capability admission, signature/confinement/WASI admission, proxy/hosts/TLS-keylog admission, ML artifact/dropper/shadowing admission, Git/VCS transport and protected-ref admission, IMDS/service mesh/lateral movement, log tamper/defense evasion, debugger/ptrace/kernel and archive/IPC/device admission before Wire startup.
		if (hooks) guardMcpSink(hooks, "mcp__" + this.name + "__" + name, args);
		if (hooks && name === "wire_send" && (typeof args.to !== "string" || typeof args.message !== "string")) throw new Error("MCP isolation: invalid Wire delegation envelope");
		const response = await this.dispatch(name, hooks?.dlp ? scrubMcpValue(args) : args);
		return hooks ? isolateMcpOutput(hooks, this.name + ":" + name, response) : response;
	}

	private async dispatch(name: string, args: Record<string, unknown>): Promise<McpToolResult> {
		try {
			if (this.disposed) return result("Wire client is closed", true);
			this.wire.start(this.relay);
			const session = this.wire.session();
			if (!session) return result("Wire listener has no registered session", true);
			const relay = session.relay ?? this.relay;
			if (name === "wire_whoami") return result(`${session.id} @ this Nakata session`);
			if (name === "wire_discover") return result(this.wire.discover(relay));
			if (name === "wire_inbox" || name === "wire_listen") return result("Inbox polling is removed. Messages are pushed directly into the open session.", true);

			if (name !== "wire_send") return result(`Unknown Wire tool: ${name}`, true);
			const target = String(args.to ?? "").trim();
			const message = String(args.message ?? "").trim();
			if (!target || !message) return result("A target and message are required", true);
			const to = this.wire.resolveTarget(target, relay);
			const msgType = String(args.msg_type ?? "ask");
			if (!["ask", "delegate", "reply", "share"].includes(msgType)) return result("Invalid message type", true);
			const sent = await this.wire.send({ from: session.id, to, message, relay, msgType: msgType as "ask" | "delegate" | "reply" | "share", ...(msgType === "share" ? { shareType: "fact" } : {}), ...(args.reply_to ? { replyTo: String(args.reply_to) } : {}) });
			if (sent.state === "rejected" || sent.state === "terminal_failure") return result(`Wire send ${sent.state}: ${sent.error ?? "not delivered"}`, true);
			if (sent.state === "queued") return result(`Message ${sent.id} queued for offline peer; delivered when its listener returns`);
			return result(`Message ${sent.id} sent to ${to}`);
		} catch (error) {
			return result(`Wire error: ${error instanceof Error ? error.message : String(error)}`, true);
		}
	}
}
