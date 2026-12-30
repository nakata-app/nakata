// Svelka ACP (Agent Client Protocol) server mode for svelka. `svelka acp` speaks
// JSON-RPC 2.0 over stdio so an ACP client (Zed, etc.) can drive the SAME engine
// the TUI and headless CLI use, via runQuery().
//
// Design notes:
//   - stdout is JSON-RPC only. All diagnostics go to stderr (see transport.ts).
//   - Filesystem capability is intentionally false in v1: the agent writes to its
//     own disk through the existing read/write/edit tools; the client re-reads the
//     file. No fs/* RPC bridge is built.
//   - The runQuery feeding recipe (provider, registry, executeTool, permission,
//     session) is copied from src/cli/headless.ts.

import { Transport, type JsonRpcMessage } from "./transport.ts";
import { runAcpInboundLoop } from "./inbound-loop.ts";
import { runQuery } from "../agent/query.ts";
import { createProviderChain, resolveProviderConfig } from "../provider/index.ts";
import type { LLMProvider } from "../provider/provider.ts";
import { buildRegistry } from "../cli/registry-setup.ts";
import { runtimeHome } from "../profile/runtime.ts";
import { resolveSessionIsolationHooks } from "../safety/isolation-policy-loader.ts";
import type { McpIsolationHooks } from "../mcp/security-proxy.ts";
import type { ToolRegistry } from "../tools/registry.ts";
import { makeExecuteTool } from "../tools/registry.ts";
import { buildUserMessage } from "../cli/at-mention.ts";
import { getSystemPrompt } from "../prompts/system.ts";
import { loadSettings } from "../config/settings.ts";
import { createSession } from "../session/store.ts";
import type { SessionHandle } from "../session/types.ts";
import type { ToolContext } from "../tools/types.ts";
import type { PermissionConfig } from "../permission/types.ts";
import type { ConversationMessage, ToolCall } from "../types/core.ts";

const PROTOCOL_VERSION = 1; // [VERIFIED] @zed-industries/agent-client-protocol PROTOCOL_VERSION

// Terminal auth (ACP auth-methods RFD): the client opens the nakata TUI, where
// the user saves a provider key with /key. The ACP registry lists only agents
// that declare an "agent" or "terminal" method here.
export const ACP_AUTH_METHODS = [
	{
		id: "nakata-key",
		name: "Set up a provider key",
		description: "Opens Nakata in a terminal. Save a key with /key openrouter <key> (or deepseek, anthropic, ...), then close it.",
		type: "terminal",
		args: [],
	},
];

interface SessionState {
	provider: LLMProvider;
	model: string;
	maxTokens: number;
	systemPrompt: string;
	registry: ToolRegistry;
	ctx: ToolContext;
	handle: SessionHandle;
	permConfig: PermissionConfig;
	cwd: string;
	messages: ConversationMessage[];
	isolationHooks?: McpIsolationHooks;
	abort?: AbortController;
}

const log = (m: string): void => {
	process.stderr.write(`[acp] ${m}\n`);
};

// ── ContentBlock[] → prompt text ─────────────────────────────────────────────
// v1 supports text blocks; other block types are surfaced as their text where
// present so nothing is silently dropped.
function promptToText(prompt: unknown): string {
	if (!Array.isArray(prompt)) return "";
	const parts: string[] = [];
	for (const block of prompt) {
		if (block && typeof block === "object") {
			const b = block as { type?: string; text?: string };
			if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
		}
	}
	return parts.join("\n");
}

// ── EngineEvent → session/update notification ────────────────────────────────
function eventToUpdate(
	ev: import("../agent/engine.ts").EngineEvent,
): Record<string, unknown> | null {
	switch (ev.type) {
		case "text":
			return { sessionUpdate: "agent_message_chunk", content: { type: "text", text: ev.content ?? "" } };
		case "thinking":
			return { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: ev.content ?? "" } };
		case "tool_call":
			if (!ev.toolCall) return null;
			return {
				sessionUpdate: "tool_call",
				toolCallId: ev.toolCall.id,
				title: ev.toolCall.name,
				status: "pending",
				rawInput: ev.toolCall.input,
			};
		case "tool_result":
			if (!ev.toolResult) return null;
			return {
				sessionUpdate: "tool_call_update",
				toolCallId: ev.toolResult.toolCallId,
				status: ev.toolResult.isError ? "failed" : "completed",
				content: [
					{ type: "content", content: { type: "text", text: ev.toolResult.content } },
				],
			};
		case "lifecycle":
			if (!ev.lifecycle) return null;
			return {
				sessionUpdate: "agent_message_chunk",
				content: {
					type: "text",
					text: `[${ev.lifecycle.state}${ev.lifecycle.status ? `:${ev.lifecycle.status}` : ""}]`,
				},
			};
		default:
			return null;
	}
}

export async function main(): Promise<void> {
	const transport = new Transport();
	const sessions = new Map<string, SessionState>();
	log("svelka ACP server ready (stdio JSON-RPC 2.0)");

	const dispatchSafely = async (msg: JsonRpcMessage): Promise<void> => {
		try {
			await dispatch(transport, sessions, msg);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			log(`handler error for ${msg.method}: ${message}`);
			if (msg.id !== undefined) transport.error(msg.id, -32603, message);
		}
	};

	await runAcpInboundLoop(
		transport.readMessages(),
		(msg) => transport.resolveResponse(msg),
		dispatchSafely,
	);
}

async function dispatch(
	transport: Transport,
	sessions: Map<string, SessionState>,
	msg: JsonRpcMessage,
): Promise<void> {
	const params = (msg.params ?? {}) as Record<string, unknown>;

	switch (msg.method) {
		case "initialize": {
			transport.send(msg.id!, {
				protocolVersion: PROTOCOL_VERSION,
				agentCapabilities: {
					loadSession: false,
					promptCapabilities: { image: false, audio: false, embeddedContext: false },
				},
				authMethods: ACP_AUTH_METHODS,
			});
			return;
		}

		case "authenticate": {
			// Terminal auth already happened out of band (the client ran the TUI,
			// the user saved a key with /key); keys are read fresh per session.
			transport.send(msg.id!, {});
			return;
		}

		case "session/new": {
			const cwd = typeof params.cwd === "string" ? params.cwd : process.cwd();
			const state = buildSession(cwd);
			state.systemPrompt = (
				await getSystemPrompt(
					state.registry.toDefinitions(),
					state.model,
					undefined,
					undefined,
					cwd,
					undefined,
					{ nonInteractive: true },
				)
			).join("\n\n");
			sessions.set(state.handle.id, state);
			log(`session/new: ${state.handle.id} cwd=${cwd} model=${state.model}`);
			transport.send(msg.id!, { sessionId: state.handle.id });
			return;
		}

		case "session/prompt": {
			const sessionId = String(params.sessionId ?? "");
			const state = sessions.get(sessionId);
			if (!state) {
				transport.error(msg.id!, -32602, `unknown sessionId: ${sessionId}`);
				return;
			}
			await runPrompt(transport, state, sessionId, promptToText(params.prompt), msg.id!);
			return;
		}

		case "session/steer": {
			const sessionId = String(params.sessionId ?? "");
			const state = sessions.get(sessionId);
			if (!state) {
				if (msg.id !== undefined) transport.error(msg.id, -32602, `unknown sessionId: ${sessionId}`);
				return;
			}
			// The inbound loop will enqueue this same message as the replacement
			// prompt after the active turn yields. Abort only the current turn.
			state.abort?.abort(new Error("steered by user"));
			log(`session/steer: ${sessionId}`);
			return;
		}

		case "session/cancel": {
			const sessionId = String(params.sessionId ?? "");
			sessions.get(sessionId)?.abort?.abort();
			log(`session/cancel: ${sessionId}`);
			return; // notification, no reply
		}

		default: {
			if (msg.id !== undefined) {
				transport.error(msg.id, -32601, `method not found: ${msg.method}`);
			}
			return;
		}
	}
}

// ── Build per-session engine wiring (headless.ts recipe) ─────────────────────
function buildSession(cwd: string): SessionState {
	const providerConfig = resolveProviderConfig();
	const provider = createProviderChain(providerConfig);
	const registry = buildRegistry();
	const { settings } = loadSettings(cwd);
	const permConfig = { ...((settings.permissions as PermissionConfig) ?? {}) };
	const ctx: ToolContext = {
		cwd,
		env: {
			PATH: process.env.PATH ?? "",
			HOME: process.env.HOME ?? "",
			USER: process.env.USER ?? "",
			SHELL: process.env.SHELL ?? "",
			TMPDIR: process.env.TMPDIR ?? "/tmp",
		},
		readFileState: new Map(),
	};
	const handle = createSession(cwd);
	const isolationHooks = resolveSessionIsolationHooks({
		cwd,
		home: runtimeHome(),
		builtins: registry.all().map((t) => t.name),
	});
	return {
		provider,
		model: providerConfig.model,
		maxTokens: providerConfig.maxTokens ?? 8192,
		systemPrompt: "",
		registry,
		ctx,
		handle,
		permConfig,
		cwd,
		messages: [],
		isolationHooks,
	};
}

async function runPrompt(
	transport: Transport,
	state: SessionState,
	sessionId: string,
	text: string,
	replyId: number | string,
): Promise<void> {
	const ac = new AbortController();
	state.abort = ac;
	state.ctx.signal = ac.signal;

	const events = runQuery({
		provider: state.provider,
		model: state.model,
		systemPrompt: state.systemPrompt,
		maxTokens: state.maxTokens,
		tools: () => state.registry.toDefinitions(),
		executeTool: makeExecuteTool(state.registry, state.ctx, undefined, state.isolationHooks),
		toolIsConcurrencySafe: (name) => state.registry.get(name)?.concurrencySafe ?? false,
		messages: [...state.messages, buildUserMessage(text)],
		permission: {
			config: state.permConfig,
			ctx: { cwd: state.cwd },
			toolIsReadOnly: (name) => state.registry.get(name)?.readOnly ?? false,
			// Bridge the engine's interactive "ask" to the ACP client. Without this,
			// headless defaults every ask to DENY and each mutating tool is rejected.
			onAsk: async (call: ToolCall): Promise<"allow" | "deny"> => {
				try {
					const res = (await transport.request("session/request_permission", {
						sessionId,
						toolCall: { toolCallId: call.id, title: call.name, rawInput: call.input },
						options: [
							{ optionId: "allow", name: "Allow", kind: "allow_once" },
							{ optionId: "reject", name: "Reject", kind: "reject_once" },
						],
					}, ac.signal)) as { outcome?: { outcome?: string; optionId?: string } };
					const o = res?.outcome;
					if (o?.outcome === "selected" && o.optionId === "allow") return "allow";
					return "deny";
				} catch {
					return "deny";
				}
			},
		},
		session: { handle: state.handle, cwd: state.cwd },
		corrections: { userMessage: text },
		retry: { maxRetries: 3 },
		compact: { enabled: true },
		signal: ac.signal,
	});

	let stopReason = "end_turn";
	try {
		for await (const ev of events) {
			if (ev.type === "done") {
				if (ev.messages) state.messages = ev.messages;
				stopReason = "end_turn";
			} else if (ev.type === "error") {
				transport.error(replyId, -32603, ev.error ?? "engine error");
				state.abort = undefined;
				return;
			} else {
				const update = eventToUpdate(ev);
				if (update) transport.notify("session/update", { sessionId, update });
			}
		}
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		if (ac.signal.aborted) {
			transport.send(replyId, { stopReason: "cancelled" });
			state.abort = undefined;
			return;
		}
		transport.error(replyId, -32603, message);
		state.abort = undefined;
		return;
	}

	if (ac.signal.aborted) stopReason = "cancelled";
	transport.send(replyId, { stopReason });
	state.abort = undefined;
}
