// Svelka sub-agent spawner. A sub-agent is just another runQuery
// invocation (same engine, same provider) with its own fresh context and a tool
// set that EXCLUDES the orchestration tools (no recursion). It collects the
// sub-agent's final text output and returns it to the parent as a tool result.
//
// Continuation: every spawn is stored in an in-memory session keyed
// by a short agentId. SendMessage(agentId, prompt) resumes that EXACT sub-agent,
// same system prompt, same tool set, same read-file state, with a new user turn
// appended to its conversation. The store lives in makeAgentRunner's closure, so
// spawn and continue share it; a fresh process starts with an empty store.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { McpIsolationHooks } from "../mcp/security-proxy.ts";
import { guardMcpSink } from "../mcp/security-proxy.ts";
import { runtimeHome } from "../profile/runtime.ts";
import { DEFAULT_MAX_DELEGATION_FANOUT } from "../safety/subagent-delegation-guard.ts";
import { runQuery } from "./query.ts";
import type { VerificationScope } from "./verification-receipts.ts";
import { ToolRegistry, makeExecuteTool } from "../tools/registry.ts";
import type { ToolContext } from "../tools/types.ts";
import type { HookManager } from "../hooks/manager.ts";
import { resolveWorkerProvider, runtimeEffort, zeusWorkerModel } from "../provider/index.ts";
import type { LLMProvider } from "../provider/provider.ts";
import type {
	ConversationMessage,
	ToolCall,
	ToolDefinition,
} from "../types/core.ts";
import { drainAgentEvents, firstAgentLine } from "./subagent-events.ts";
import { resolveAgentMaxTurns, SUBAGENT_ORCHESTRATION_TOOLS } from "./subagent-policy.ts";
import type {
	PermissionConfig,
	PermissionContext,
} from "../permission/types.ts";

/** What a spawned sub-agent call resolves to (shaped like a tool result). */
export interface SpawnResult {
	content: string;
	isError?: boolean;
	/** The id under which this sub-agent is stored, so it can be resumed via
	 *  ctx.continueAgent / the SendMessage tool. Absent on a hard pre-run error. */
	agentId?: string;
}

export interface SpawnAgentArgs {
	delegationIsolation?: McpIsolationHooks;
	/** Internal host capability used by the Swarm verifier, never model input. */
	verificationScope?: VerificationScope;
	signal?: AbortSignal;
	readOnly?: boolean;
	prompt: string;
	description?: string;
	subagentType?: string;
	/** If set, only these tools are registered (minus orchestration). Overrides disallowedTools. */
	allowedTools?: string[];
	/** Additionally exclude these tool names from the sub-registry. */
	disallowedTools?: string[];
	/** Extra instructions prepended to the sub-agent's system prompt. */
	agentInstructions?: string;
	/** "inline" (default): wait for result. "background": fire-and-forget, return agentId immediately. */
	isolation?: "inline" | "background";
	/** Optional model override for this sub-agent. */
	model?: string;
	/** Optional working-directory override (e.g., isolated git worktree for parallel Swarm writes). */
	cwd?: string;
}

export interface ContinueAgentArgs {
	agentId: string;
	prompt: string;
	/** Optional model override for this follow-up turn. */
	model?: string;
}

export interface SpawnAgentDeps {
	provider: LLMProvider;
	model: string;
	maxTokens: number;
	/** Build the sub-agent system prompt from its (Agent-excluded) tool set. */
	buildSystemPrompt: (tools: ToolDefinition[]) => Promise<string>;
	/** The full registry; the sub-agent gets a copy with orchestration removed. */
	baseRegistry: ToolRegistry;
	/** Parent context, cwd/env are inherited; readFileState is NOT shared. */
	baseCtx: ToolContext;
	/** Permission gating for the sub-agent (inherits the parent's config). */
	permission?: { config: PermissionConfig; ctx: PermissionContext };
	/**
	 * Optional interactive permission handler. When a sub-agent tool call resolves
	 * to 'ask', this decides allow/deny. Absent in headless (ask → deny); wired by
	 * an interactive (TUI) entrypoint so a sub-agent can prompt the user too.
	 */
	onAsk?: (call: ToolCall, why?: string) => Promise<"allow" | "deny">;
	/**
	 * Optional parent hook manager. PreToolUse/PostToolUse/PreCompact/Stop fire
	 * inside the sub-agent's own runQuery; SubagentStop fires here once it ends.
	 */
	hooks?: HookManager;
	maxTurns?: number;
	signal?: AbortSignal;
	/** Called on each tool call the sub-agent makes, for live progress display. */
	onToolCall?: (
		toolName: string,
		input: Record<string, unknown>,
		agent?: AgentMeta,
	) => void;
	/** Called with streamed text chunks, for the TUI live-output focus view. */
	onText?: (delta: string, agent?: AgentMeta) => void;
	/** Lifecycle phases so the TUI can render each sub-agent as its own row
	 * (start opens the row, done/error closes it with elapsed/tokens/summary). */
	onPhase?: (
		phase: "start" | "done" | "error",
		agent: AgentMeta,
		info?: {
			startedAt?: number;
			tokens?: { input: number; output: number };
			summary?: string;
		},
	) => void;
	/** Optional directory for persisting sub-agent sessions across restarts. */
	persistDir?: string;
	/** Host-owned MCP/cross-carrier isolation hooks enforced on sub-agent delegation and execution. */
	delegationIsolation?: McpIsolationHooks;
	/** Called when a background (`isolation: "background"`) sub-agent finishes so the parent turn can react without polling. */
	onBackgroundComplete?: (info: {
		agentId: string;
		type: string;
		task: string;
		content: string;
		isError?: boolean;
	}) => void;
}

/** Identity of a running sub-agent, threaded through progress callbacks so
 * concurrent agents render as separate labeled rows. */
export interface AgentMeta {
	id: string;
	/** Subagent type shown as the row's worker type (e.g. "Explore", "agent"). */
	type: string;
	/** One-line task label: description if given, else the prompt's first line. */
	task: string;
}

/** A stored, resumable sub-agent: its identity (prompt/tools/ctx) plus the full
 *  conversation so far. messages is REPLACED with the latest snapshot each run. */
interface AgentSession {
	delegationIsolation?: McpIsolationHooks;
	id: string;
	model?: string;
	readOnly?: boolean;
	allowedTools?: string[];
	disallowedTools?: string[];
	systemPrompt: string;
	subTools: ToolDefinition[];
	subRegistry: ToolRegistry;
	subCtx: ToolContext;
	messages: ConversationMessage[];
	/** The sub-agent's last final output (clean, no resume header), for agent://. */
	lastOutput?: string;
	/** Row identity for progress callbacks (type + one-line task label). */
	meta: AgentMeta;
	running?: Promise<unknown>;
}

interface PersistedAgentSession {
	version: 1;
	id: string;
	model?: string;
	readOnly?: boolean;
	allowedTools?: string[];
	disallowedTools?: string[];
	systemPrompt: string;
	taskSessionId?: string;
	messages: ConversationMessage[];
	lastOutput?: string;
	meta: AgentMeta;
	updatedAt: number;
}

/**
 * Build the agent runner: a spawn closure (Agent tool) and a continue closure
 * (SendMessage tool) that SHARE one in-memory session store. Attach spawn to
 * ctx.spawnAgent and continue to ctx.continueAgent on the same entrypoint.
 */
export function makeAgentRunner(deps: SpawnAgentDeps): {
	spawn: (args: SpawnAgentArgs) => Promise<SpawnResult>;
	continueAgent: (args: ContinueAgentArgs) => Promise<SpawnResult>;
	readAgentOutput: (id: string) => { content: string; isError?: boolean };
} {
	const store = new Map<string, AgentSession>();
	let counter = 0;
	let admittedChildren = 0;

	const persistEnabled = process.env.SVELKA_PERSIST_SUBAGENTS !== "0";
	const persistRoot = deps.persistDir ?? join(runtimeHome(), ".svelka", "agent-sessions");
	const cwdScope = createHash("sha256").update(deps.baseCtx.cwd).digest("hex").slice(0, 12);

	function buildSubRegistry(opts: {
		readOnly?: boolean;
		allowedTools?: string[];
		disallowedTools?: string[];
	}): ToolRegistry {
		const allowedSet = opts.allowedTools ? new Set(opts.allowedTools) : undefined;
		const disallowedSet = opts.disallowedTools ? new Set(opts.disallowedTools) : undefined;
		const subRegistry = new ToolRegistry();
		for (const t of deps.baseRegistry.all()) {
			if (SUBAGENT_ORCHESTRATION_TOOLS.has(t.name)) continue;
			if (t.name.startsWith("Computer") && t.name !== "ComputerUse" && !allowedSet?.has(t.name)) {
				continue;
			}
			if (opts.readOnly && !t.readOnly) continue;
			if (allowedSet && !allowedSet.has(t.name)) continue;
			if (disallowedSet && disallowedSet.has(t.name)) continue;
			subRegistry.register(t);
		}
		return subRegistry;
	}

	function persistPath(agentId: string): string | null {
		if (!persistEnabled) return null;
		const clean = agentId.trim();
		if (!clean || !/^[A-Za-z0-9_-]{1,64}$/.test(clean)) return null;
		return join(persistRoot, `${cwdScope}-${clean}.json`);
	}

	function saveSessionToDisk(session: AgentSession): void {
		const target = persistPath(session.id);
		if (!target) return;
		try {
			mkdirSync(persistRoot, { recursive: true, mode: 0o700 });
			const payload: PersistedAgentSession = {
				version: 1,
				id: session.id,
				model: session.model,
				readOnly: session.readOnly,
				allowedTools: session.allowedTools,
				disallowedTools: session.disallowedTools,
				systemPrompt: session.systemPrompt,
				taskSessionId: session.subCtx.taskSessionId,
				messages: session.messages,
				lastOutput: session.lastOutput,
				meta: session.meta,
				updatedAt: Date.now(),
			};
			const tmp = `${target}.tmp.${process.pid}`;
			writeFileSync(tmp, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
			renameSync(tmp, target);
		} catch {
			// Persistence is best-effort; never fail a sub-agent turn on disk errors.
		}
	}

	function loadSessionFromDisk(agentId: string): AgentSession | undefined {
		const target = persistPath(agentId);
		if (!target) return undefined;
		try {
			const raw = JSON.parse(readFileSync(target, "utf8")) as Partial<PersistedAgentSession>;
			if (raw.version !== 1 || raw.id !== agentId || !Array.isArray(raw.messages) || typeof raw.systemPrompt !== "string") {
				return undefined;
			}
			const subRegistry = buildSubRegistry({
				readOnly: raw.readOnly,
				allowedTools: raw.allowedTools,
				disallowedTools: raw.disallowedTools,
			});
			const subTools = subRegistry.toDefinitions();
			const subCtx: ToolContext = {
				taskSessionId: raw.taskSessionId ?? crypto.randomUUID(),
				cwd: deps.baseCtx.cwd,
				env: deps.baseCtx.env,
				signal: AbortSignal.any([deps.signal, deps.baseCtx.signal].filter(Boolean) as AbortSignal[]),
				readFileState: new Map(),
			};
			const rehydrated: AgentSession = {
				delegationIsolation: deps.delegationIsolation
					? {
							...deps.delegationIsolation,
							delegationAgentChain: [...(deps.delegationIsolation.delegationAgentChain ?? ["main"]), raw.id],
						}
					: undefined,
				id: raw.id,
				model: raw.model,
				readOnly: raw.readOnly,
				allowedTools: raw.allowedTools,
				disallowedTools: raw.disallowedTools,
				systemPrompt: raw.systemPrompt,
				subTools,
				subRegistry,
				subCtx,
				messages: raw.messages,
				lastOutput: raw.lastOutput,
				meta: raw.meta ?? { id: raw.id, type: "agent", task: "resumed sub-agent" },
			};
			store.set(rehydrated.id, rehydrated);
			return rehydrated;
		} catch {
			return undefined;
		}
	}

	// One run of a sub-agent's conversation: feeds session.messages to runQuery,
	// drains the stream, fires SubagentStop, and updates session.messages with the
	// post-run snapshot. Returns the sub-agent's final text (shaped as a result).
	async function runConversation(session: AgentSession, verificationScope?: VerificationScope): Promise<SpawnResult> {
		const startedAt = Date.now();
		const meta = session.meta;
		deps.onPhase?.("start", meta, { startedAt });
		const targetModel =
			session.model ??
			(session.readOnly ? zeusWorkerModel(deps.model) : deps.model);
		const targetProvider = resolveWorkerProvider(
			deps.provider,
			deps.model,
			targetModel,
		);
		const events = runQuery({
			provider: targetProvider,
			model: targetModel,
			systemPrompt: session.systemPrompt,
			cacheSessionId: session.subCtx.taskSessionId,
			maxTokens: deps.maxTokens,
			reasoningEffort: runtimeEffort(),
			tools: session.subTools,
			executeTool: makeExecuteTool(session.subRegistry, session.subCtx, undefined, session.delegationIsolation),
			verificationScope,
			messages: session.messages,
			permission: deps.permission
				? {
						config: deps.permission.config,
						ctx: { ...deps.permission.ctx, cwd: session.subCtx.cwd },
						toolIsReadOnly: (name) =>
							session.subRegistry.get(name)?.readOnly ?? false,
						onAsk: deps.onAsk,
					}
				: undefined,
			// SECURITY: the sub-agent runs UNDER the same hook gate as the parent,
			// otherwise PreToolUse blocks are bypassable by routing a dangerous call
			// through Agent/SendMessage. SubagentStop fires once below.
			hooks: deps.hooks,
			retry: { maxRetries: 3 },
			compact: { enabled: true },
			maxTurns: deps.maxTurns ?? resolveAgentMaxTurns(),
			// Only the top-level user turn may write durable evolution/learning state.
			// Agent/Swarm workers are evidence producers; letting them self-learn would
			// recursively amplify internal prompts and partial worker outcomes.
			evolution: { enabled: false },
			signal: session.subCtx.signal,
		});

		const { text, errored, errorMsg, finalMessages, usage } = await drainAgentEvents(
			events,
			(name, input) => deps.onToolCall?.(name, input, meta),
			(delta) => deps.onText?.(delta, meta),
		);

		if (deps.hooks) {
			await deps.hooks.run("SubagentStop", { stop_hook_active: false });
		}

		// Persist the post-run snapshot so the NEXT continuation resumes from here.
		// On error finalMessages is absent; session.messages keeps the turn we fed
		// in (at least the user prompt), so a retry continues rather than losing it.
		if (finalMessages) session.messages = finalMessages;

		if (errored) {
			const partial = text.trim();
			if (partial) {
				session.lastOutput = `${partial}\n\n[sub-agent stopped early: ${errorMsg}. Output above is PARTIAL; verify before trusting, or resume with SendMessage.]`;
				saveSessionToDisk(session);
				deps.onPhase?.("done", meta, {
					startedAt,
					tokens: usage,
					summary: `(partial) ${firstAgentLine(partial)}`,
				});
				return {
					content: session.lastOutput,
					agentId: session.id,
				};
			}
			session.lastOutput = `sub-agent error: ${errorMsg}`;
			saveSessionToDisk(session);
			deps.onPhase?.("error", meta, {
				startedAt,
				tokens: usage,
				summary: firstAgentLine(errorMsg),
			});
			return {
				content: session.lastOutput,
				isError: true,
				agentId: session.id,
			};
		}
		const out = text.trim();
		session.lastOutput = out || "(sub-agent produced no text output)";
		saveSessionToDisk(session);
		deps.onPhase?.("done", meta, {
			startedAt,
			tokens: usage,
			summary: out ? firstAgentLine(out) : "(no text output)",
		});
		return {
			content: session.lastOutput,
			agentId: session.id,
		};
	}

	// Serialize all runs on a session. The caller supplies `prepare`, which runs
	// AFTER any in-flight run for this session has finished (so it observes the
	// latest session.messages), typically to append a new user turn. Only then
	// does runConversation start. The chain is stored on session.running so the
	// next caller waits for THIS run too. Errors are contained: a failed run does
	// not poison the chain (runConversation already converts errors into results).
	function enqueueRun(
		session: AgentSession,
		prepare?: () => void,
		verificationScope?: VerificationScope,
	): Promise<SpawnResult> {
		const prior = session.running ?? Promise.resolve();
		const next = prior.then(() => {
			prepare?.();
			return runConversation(session, verificationScope);
		});
		// Keep the chain alive even if this run rejects, so a later continuation
		// still serializes after it instead of racing a half-finished run.
		session.running = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	async function spawn({
		delegationIsolation,
		verificationScope,
		signal,
		readOnly,
		prompt,
		description,
		subagentType,
		allowedTools,
		disallowedTools,
		agentInstructions,
		isolation,
		model,
		cwd,
	}: SpawnAgentArgs): Promise<SpawnResult> {
		if (!prompt.trim()) {
			return { content: "sub-agent prompt is empty", isError: true };
		}

		const hostIsolation = delegationIsolation ?? deps.delegationIsolation;
		if (hostIsolation) {
			try { guardMcpSink(hostIsolation, "Agent", { prompt, ...(agentInstructions ? { agentInstructions } : {}) }); }
			catch { return { content: "MCP isolation: unsafe sub-agent delegation", isError: true }; }
			if (admittedChildren >= (hostIsolation.maxDelegationFanout ?? DEFAULT_MAX_DELEGATION_FANOUT)) return { content: "MCP isolation: delegation fanout limit", isError: true };
			admittedChildren++;
		}
		// Sub-registry excludes the orchestration tools (no recursive spawn, no
		// continuation, no Zeus/Nest dispatch from inside a sub-agent); allowedTools
		// narrows it as an allowlist and disallowedTools subtracts further.
		const subRegistry = buildSubRegistry({ readOnly, allowedTools, disallowedTools });
		const subTools = subRegistry.toDefinitions();
		let systemPrompt = await deps.buildSystemPrompt(subTools);
		if (agentInstructions) {
			// Append per-agent instructions AFTER the shared base system prompt so
			// concurrent Swarm/sub-agent workers keep an identical base KV prefix.
			systemPrompt = `${systemPrompt}\n\n---\n\n${agentInstructions}`;
		}

		// Fresh sub-context: inherit cwd/env + signal, fresh readFileState, and NO
		// spawnAgent/continueAgent (a sub-agent cannot spawn or continue agents).
		const subCtx: ToolContext = {
			// agent_1 repeats across runners; use a unique, continuation-stable scope.
			taskSessionId: crypto.randomUUID(),
			cwd: cwd ?? deps.baseCtx.cwd,
			env: deps.baseCtx.env,
			signal: AbortSignal.any([signal, deps.signal, deps.baseCtx.signal].filter(Boolean) as AbortSignal[]),
			readFileState: new Map(),
		};

		const agentId = `agent_${++counter}`;
		const session: AgentSession = {
			delegationIsolation: hostIsolation ? { ...hostIsolation, delegationAgentChain: [...(hostIsolation.delegationAgentChain ?? ["main"]), agentId] } : undefined,
			id: agentId,
			model,
			readOnly,
			allowedTools,
			disallowedTools,
			systemPrompt,
			subTools,
			subRegistry,
			subCtx,
			messages: [{ type: "user", content: prompt }],
			meta: {
				id: agentId,
				type: subagentType || "agent",
				task: firstAgentLine(description || prompt),
			},
		};
		store.set(session.id, session);
		saveSessionToDisk(session);

		// Background mode: fire-and-forget, return agentId immediately. Routed
		// through enqueueRun so a SendMessage that arrives while it is still
		// running serializes after it instead of racing session.messages.
		if (verificationScope && isolation === "background") {
			return { content: "Verifier execution must be joined inline", isError: true };
		}
		if (isolation === "background") {
			enqueueRun(session)
				.then((result) => {
					deps.onBackgroundComplete?.({
						agentId: session.id,
						type: session.meta.type,
						task: session.meta.task,
						content: result.content,
						isError: result.isError,
					});
				})
				.catch((err) => {
					const msg = err instanceof Error ? err.message : String(err);
					deps.onBackgroundComplete?.({
						agentId: session.id,
						type: session.meta.type,
						task: session.meta.task,
						content: `background sub-agent failed: ${msg}`,
						isError: true,
					});
				});
			return {
				content: `[background sub-agent ${session.id} started — you will be notified automatically when it completes; use SendMessage({ agent_id: "${session.id}", prompt }) to send follow-ups]`,
				agentId: session.id,
			};
		}

		const result = await enqueueRun(session, undefined, verificationScope);
		// Surface the id so the parent can resume this sub-agent with SendMessage.
		const header = `[sub-agent ${session.id}, resume with SendMessage({ agent_id: "${session.id}", prompt })]`;
		return { ...result, content: `${header}\n\n${result.content}` };
	}

	async function continueAgent({
		agentId,
		prompt,
		model,
	}: ContinueAgentArgs): Promise<SpawnResult> {
		if (!prompt.trim()) {
			return { content: "continuation prompt is empty", isError: true };
		}
		const session = store.get(agentId) ?? loadSessionFromDisk(agentId);
		if (!session) {
			const known = [...store.keys()];
			const hint = known.length
				? `known sub-agents: ${known.join(", ")}`
				: "no sub-agents have been spawned in this session yet";
			return {
				content: `no sub-agent with id "${agentId}" (${hint})`,
				isError: true,
			};
		}
		if (session.delegationIsolation) {
			try { guardMcpSink(session.delegationIsolation, "SendMessage", { prompt }); }
			catch { return { content: "MCP isolation: unsafe sub-agent continuation", isError: true }; }
		}
		// The new user turn is appended inside enqueueRun's prepare, so it lands only
		// after any in-flight run snapshotted session.messages — a background run
		// plus a continuation cannot interleave and drop a turn.
		return enqueueRun(session, () => {
			if (model) session.model = model;
			session.messages = [
				...session.messages,
				{ type: "user", content: prompt },
			];
		});
	}

	// Read a stored sub-agent's last output by id (backs the Read tool's agent://
	// scheme). Rehydrates from disk if the process restarted.
	function readAgentOutput(id: string): { content: string; isError?: boolean } {
		const trimmed = id.trim();
		const session = store.get(trimmed) ?? loadSessionFromDisk(trimmed);
		if (!session) {
			const known = [...store.keys()];
			const hint = known.length
				? `known sub-agents: ${known.join(", ")}`
				: "no sub-agents have been spawned in this session yet";
			return {
				content: `no sub-agent with id "${id}" (${hint})`,
				isError: true,
			};
		}
		if (session.lastOutput === undefined) {
			return {
				content: `sub-agent "${id}" has not produced output yet`,
				isError: true,
			};
		}
		return { content: session.lastOutput };
	}

	return { spawn, continueAgent, readAgentOutput };
}

/**
 * Asynchronously prune persisted sub-agent session snapshots older than maxAgeMs
 * (default 7 days) so ~/.nakata/agent-sessions stays bounded without blocking TUI startup.
 */
export async function pruneExpiredSubagentSessions(
	persistDir: string = join(runtimeHome(), ".svelka", "agent-sessions"),
	opts: { maxAgeMs?: number; maxDelete?: number } = {},
): Promise<{ scanned: number; deleted: number }> {
	const { readdir, stat, rm } = await import("node:fs/promises");
	const maxAgeMs = opts.maxAgeMs ?? 7 * 24 * 60 * 60 * 1000;
	const maxDelete = opts.maxDelete ?? 250;
	const cutoff = Date.now() - maxAgeMs;
	let entries: import("node:fs").Dirent[];
	try {
		entries = await readdir(persistDir, { withFileTypes: true });
	} catch {
		return { scanned: 0, deleted: 0 };
	}
	let scanned = 0;
	let deleted = 0;
	for (const entry of entries) {
		if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
		scanned++;
		const full = join(persistDir, entry.name);
		try {
			const st = await stat(full);
			if (st.mtimeMs >= cutoff) continue;
			await rm(full, { force: true });
			deleted++;
			if (deleted >= maxDelete) break;
		} catch {
			// ignore raced deletions
		}
	}
	return { scanned, deleted };
}

/**
 * Back-compat: build just the spawnAgent closure. Equivalent to
 * makeAgentRunner(deps).spawn, but without a paired continue closure (the
 * sub-agents it spawns cannot be resumed). Prefer makeAgentRunner at entrypoints.
 */
export function makeSpawnAgent(
	deps: SpawnAgentDeps,
): (args: SpawnAgentArgs) => Promise<SpawnResult> {
	return makeAgentRunner(deps).spawn;
}
