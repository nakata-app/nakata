import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { redactSecrets } from "../agent/secret-guard.ts";
import { makeAgentRunner } from "../agent/subagent.ts";
import { createTaskRuleArchive, type TaskRuleArchive } from "../agent/task-intent.ts";
import { buildGatedToolRunner } from "../agent/tool-runner.ts";
import { agentRegistry } from "../agents/registry.ts";
import { buildRegistry } from "../cli/registry-setup.ts";
import { loadSettings } from "../config/settings.ts";
import { wireDirectors } from "../director/wire.ts";
import { normalizeHookSettings } from "../hooks/config.ts";
import { HookManager } from "../hooks/manager.ts";
import { LspManager } from "../lsp/index.ts";
import { McpManager } from "../mcp/index.ts";
import type { McpIsolationHooks } from "../mcp/security-proxy.ts";
import { wireMcpContext } from "../mcp/wire.ts";
import { ensureMnemonicsDaemon } from "../memory/mnemonics-daemon.ts";
import { retrieveTurnMemory } from "../memory/mnemonics-turn.ts";
import { flushPendingMemory } from "../memory/pending.ts";
import { PeerActivityWriter } from "../peer-activity/bus.ts";
import type { PermissionConfig } from "../permission/types.ts";
import { runtimeHome } from "../profile/runtime.ts";
import { createProviderChain, resolveProviderConfig } from "../provider/index.ts";
import { resolveSessionIsolationHooks } from "../safety/isolation-policy-loader.ts";
import { resolveSandbox, type SandboxSettings } from "../sandbox/index.ts";
import { saveSessionMeta } from "../session/meta.ts";
import { createSession } from "../session/store.ts";
import { buildSkillRegistry } from "../skills/index.ts";
import { createAuditLog } from "../tools/audit-log.ts";
import { makeExecuteTool, type ToolRegistry } from "../tools/registry.ts";
import type { Tool, ToolContext, ToolResultData } from "../tools/types.ts";
import { createUndoLog } from "../tools/undo-log.ts";
import { forDisplayResult, toolDiff, toolPreview } from "../tui2/shared/reducer.ts";
import type { ToolCall } from "../types/core.ts";
import { PeerChannelEndpoint, type PeerOperatorMessage } from "./channel.ts";
import { PeerTurnMemory, type PeerTurnOutcome } from "./turn-memory.ts";

const HIDDEN_PEER_TOOLS = new Set([
	"AskUserQuestion",
	"Suggestions",
	"SetPermissionMode",
	"EnterPlanMode",
	"ExitPlanMode",
	"EnterWorktree",
	"ExitWorktree",
	"SlashCommand",
	"StructuredOutput",
	"Shadow",
]);

const SAFE_ENV_KEYS = [
	"PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "TZ", "LANG",
	"LANGUAGE", "LC_ALL", "LC_CTYPE", "LC_MESSAGES", "TMPDIR", "TMP", "TEMP",
] as const;

export interface PeerRuntimeOptions {
	cwd: string;
	allowedRoots: string[];
	activityRoot?: string;
	activityHome?: string;
	channelHome?: string;
	actor?: string;
	peerId?: string;
	workspaceBranch?: string | null;
	workspaceBaseSha?: string | null;
	workspaceIsolation?: "worktree" | "shared";
	autoApproveSafe?: boolean;
	onDiagnostic?: (line: string) => void;
}

export interface PeerContextSnapshot {
	turnId: string;
	memoryIds: number[];
	sessionId: string;
	peerId: string;
	actor: string;
	cwd: string;
	workspaceIsolation: "worktree" | "shared";
	workspaceBranch: string | null;
	workspaceBaseSha: string | null;
	model: string;
	permissionMode: string;
	toolCount: number;
	memory: string;
	runtimeContext: string;
	inbox: PeerOperatorMessage[];
}

function peerDisplayText(content: string): string {
	const redacted = redactSecrets(content).text;
	// Read may append an internal model-facing <system-reminder>. The external
	// peer still receives that full result; the human TUI observer should only
	// see the actual tool output, not internal prompt scaffolding.
	const operatorVisible = redacted.replace(
		/\n?<system-reminder>[\s\S]*?<\/system-reminder>\s*$/i,
		"",
	);
	return forDisplayResult(operatorVisible).result;
}

function safeEnv(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const key of SAFE_ENV_KEYS) {
		const value = process.env[key];
		if (typeof value === "string") env[key] = value;
	}
	return env;
}

function canonicalDirectory(path: string): string {
	const real = realpathSync(resolve(path));
	if (!statSync(real).isDirectory()) throw new Error(`not a directory: ${path}`);
	return real;
}

function ensureWithinRoots(path: string, roots: string[]): string {
	const target = canonicalDirectory(path);
	const allowed = roots.some((root) => {
		const rel = relative(root, target);
		return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
	});
	if (!allowed) throw new Error(`peer cwd is outside configured roots: ${target}`);
	return target;
}

export class PeerRuntime {
	readonly cwd: string;
	readonly sessionId: string;
	readonly model: string;
	readonly peerId: string;
	readonly actor: string;
	readonly workspaceIsolation: "worktree" | "shared";
	readonly workspaceBranch: string | null;
	readonly workspaceBaseSha: string | null;
	readonly registry: ToolRegistry;
	readonly ctx: ToolContext;

	private readonly allowedRoots: string[];
	private readonly hooks: HookManager;
	private readonly mcp: McpManager;
	private readonly lsp: LspManager;
	private readonly permission: PermissionConfig;
	private readonly activity: PeerActivityWriter;
	private readonly channel: PeerChannelEndpoint;
	private readonly executeRaw: ReturnType<typeof makeExecuteTool>;
	private readonly runner: ReturnType<typeof buildGatedToolRunner>;
	private readonly onDiagnostic: (line: string) => void;
	private readonly startupContext: string;
	private ruleArchive?: TaskRuleArchive;
	private readonly abort: AbortController;
	private closed = false;
	private callSeq = 0;
	private readonly turnMemory: PeerTurnMemory;

	private constructor(args: {
		cwd: string;
		allowedRoots: string[];
		registry: ToolRegistry;
		ctx: ToolContext;
		hooks: HookManager;
		mcp: McpManager;
		lsp: LspManager;
		permission: PermissionConfig;
		activity: PeerActivityWriter;
		channel: PeerChannelEndpoint;
		model: string;
		peerId: string;
		actor: string;
		workspaceIsolation: "worktree" | "shared";
		workspaceBranch: string | null;
		workspaceBaseSha: string | null;
		onDiagnostic: (line: string) => void;
		startupContext: string;
		isolationHooks?: McpIsolationHooks;
		abort: AbortController;
	}) {
		this.cwd = args.cwd;
		this.allowedRoots = args.allowedRoots;
		this.registry = args.registry;
		this.ctx = args.ctx;
		this.hooks = args.hooks;
		this.mcp = args.mcp;
		this.lsp = args.lsp;
		this.permission = args.permission;
		this.activity = args.activity;
		this.channel = args.channel;
		this.model = args.model;
		this.peerId = args.peerId;
		this.actor = args.actor;
		this.workspaceIsolation = args.workspaceIsolation;
		this.workspaceBranch = args.workspaceBranch;
		this.workspaceBaseSha = args.workspaceBaseSha;
		this.sessionId = args.ctx.taskSessionId!;
		this.turnMemory = new PeerTurnMemory({ cwd: this.cwd, sessionId: this.sessionId, signal: this.ctx.signal });
		this.onDiagnostic = args.onDiagnostic;
		this.startupContext = args.startupContext;
		this.ruleArchive = createTaskRuleArchive();
		if (args.startupContext) this.ruleArchive.applyUserText(args.startupContext);
		this.abort = args.abort;
		this.executeRaw = makeExecuteTool(
			this.registry,
			this.ctx,
			(call, chunk) => {
				this.activity.toolOutput(call.id, chunk);
			},
			args.isolationHooks,
		);
		const gated = buildGatedToolRunner(
			this.executeRaw,
			{
				config: this.permission,
				ctx: { cwd: this.cwd },
				toolIsReadOnly: (name) => this.registry.get(name)?.readOnly ?? false,
			},
			this.hooks,
			undefined,
			undefined,
			this.model,
			undefined,
			undefined,
			{
				normalizeInput: (name, input) => this.registry.normalizeInput(name, input),
				getTaskRules: () => this.ensureRuleArchive().snapshot(),
			},
		);
		this.runner = gated;
	}
static async create(options: PeerRuntimeOptions): Promise<PeerRuntime> {
		const roots = options.allowedRoots.map(canonicalDirectory);
		if (roots.length === 0) throw new Error("peer runtime requires at least one allowed root");
		const cwd = ensureWithinRoots(options.cwd, roots);
		const onDiagnostic = options.onDiagnostic ?? (() => undefined);
		const ac = new AbortController();
		const session = createSession(cwd);
		const actor = options.actor?.trim() || "ChatGPT Peer";
		const peerId = options.peerId?.trim() || session.id.slice(0, 8);
		const workspaceIsolation = options.workspaceIsolation ?? "shared";
		const activityRoot = canonicalDirectory(options.activityRoot ?? cwd);
		const activity = new PeerActivityWriter(
			activityRoot,
			session.id,
			actor,
			options.activityHome,
		);
		const ctx: ToolContext = {
			cwd,
			env: safeEnv(),
			signal: ac.signal,
			readFileState: new Map(),
			taskSessionId: session.id,
			swarmSessionId: session.id,
		};
		ctx.undoLog = createUndoLog(cwd, session.id);
		ctx.auditLog = createAuditLog(cwd, session.id);
		void ensureMnemonicsDaemon({
			signal: ac.signal,
			log: (line) => onDiagnostic(line),
		}).catch(() => {
			/* fail-open: a missing memory daemon must never block peer tool use */
		});

		const { settings } = loadSettings(cwd);
		ctx.sandbox = resolveSandbox(settings as { sandbox?: SandboxSettings }) ?? undefined;
		const permission: PermissionConfig = {
			...((settings.permissions as PermissionConfig | undefined) ?? {}),
		};
		if (options.autoApproveSafe !== false) permission.autoApprove = { enabled: true };

		const hooks = new HookManager({
			settings: normalizeHookSettings(settings.hooks),
			cwd,
			env: { ...process.env, SVELKA_PROJECT_DIR: cwd } as Record<string, string>,
			sessionId: session.id,
			transcriptPath: session.path,
			signal: ac.signal,
		});

		let startupContext = "";
		if (hooks.hasAnyHooks) {
			const start = await hooks.run("SessionStart", { source: "peer_mcp" });
			if (start.blocked || start.stop) {
				throw new Error(start.reason ?? start.stopReason ?? "SessionStart hook blocked peer runtime");
			}
			startupContext = start.additionalContext ?? "";
		}

		const registry = buildRegistry();
		const isolationHooks = resolveSessionIsolationHooks({
			cwd,
			home: runtimeHome(),
			builtins: registry.all().map((t) => t.name),
		});
		const mcp = new McpManager(cwd, isolationHooks ? { isolation: isolationHooks } : undefined);
		await mcp.start((line) => onDiagnostic(`[mcp] ${line}`), {
			forceLazy: true,
		});
		for (const tool of mcp.bridgedTools()) {
			if (!registry.get(tool.name)) registry.register(tool);
		}
		wireMcpContext(mcp, registry, ctx);

		const lsp = new LspManager(cwd);
		lsp.start((line) => onDiagnostic(`[lsp] ${line}`));
		if (lsp.hasServers()) {
			ctx.lspDiagnostics = (path, text) =>
				Promise.race([
					lsp.diagnostics(path, text),
					new Promise<null>((resolve) => {
						const timer = setTimeout(() => resolve(null), 100);
						timer.unref?.();
					}),
				]);
			ctx.lspNavigate = (action, path, line, character, query) =>
				lsp.navigate(action, path, line, character, query);
		}

		const providerConfig = resolveProviderConfig();
		const provider = createProviderChain(providerConfig);
		agentRegistry.load(cwd);
		const skillRegistry = buildSkillRegistry(cwd);
		ctx.loadSkill = async (name, args) => {
			const skill = skillRegistry.load(name);
			if (!skill) return { content: `Skill '${name}' not found.`, isError: true };
			return {
				content: `# Skill: ${skill.meta.name}\n\n${skill.body}${args ? `\n\nArguments: ${args}` : ""}`,
			};
		};

		const agentRunner = makeAgentRunner({
			provider,
			model: providerConfig.model,
			maxTokens: providerConfig.maxTokens ?? 8192,
			buildSystemPrompt: async (subTools) => {
				const { getSystemPrompt } = await import("../prompts/system.ts");
				return (
					await getSystemPrompt(
						subTools,
						providerConfig.model,
						undefined,
						undefined,
						cwd,
						undefined,
						{ nonInteractive: true },
					)
				).join("\n\n");
			},
			baseRegistry: registry,
			baseCtx: ctx,
			delegationIsolation: isolationHooks,
			permission: { config: permission, ctx: { cwd } },
			hooks,
			signal: ac.signal,
		});
		ctx.spawnAgent = agentRunner.spawn;
		ctx.continueAgent = agentRunner.continueAgent;
		ctx.readAgentOutput = agentRunner.readAgentOutput;

		wireDirectors({
			ctx, provider, model: providerConfig.model, maxTokens: providerConfig.maxTokens ?? 8192,
			registry, permission: { config: permission, ctx: { cwd } }, hooks, signal: ac.signal,
			delegationIsolation: isolationHooks,
		});

		// Register presence only after every fallible runtime dependency has
		// initialized. A startup failure must never leave a live-looking peer
		// heartbeat behind for the TUI to route messages to.
		const channel = new PeerChannelEndpoint({
			cwd,
			peerId,
			actor,
			sessionId: session.id,
			branch: options.workspaceBranch ?? null,
			channelHome: options.channelHome,
		});

		const runtime = new PeerRuntime({
			cwd,
			allowedRoots: roots,
			registry,
			ctx,
			hooks,
			mcp,
			lsp,
			permission,
			activity,
			channel,
			model: providerConfig.model,
			peerId,
			actor,
			workspaceIsolation,
			workspaceBranch: options.workspaceBranch ?? null,
			workspaceBaseSha: options.workspaceBaseSha ?? null,
			onDiagnostic,
			startupContext,
			isolationHooks,
			abort: ac,
		});
		activity.sessionStart();
		return runtime;
	}

	private ensureRuleArchive(): TaskRuleArchive {
		if (!this.ruleArchive) {
			this.ruleArchive = createTaskRuleArchive();
			if (this.startupContext) this.ruleArchive.applyUserText(this.startupContext);
		}
		return this.ruleArchive;
	}

	exposedTools(): Tool[] {
		return this.registry
			.all()
			.filter((tool) => !HIDDEN_PEER_TOOLS.has(tool.name));
	}

	async context(query: string): Promise<PeerContextSnapshot> {
		if (this.closed) throw new Error("peer runtime is closed");
		this.activity.turn();
		const text = query.trim().slice(0, 6_000);
		if (text) this.ensureRuleArchive().applyUserText(text);
		// Reserve ownership before retrieval yields; late RPC results cannot
		// supersede the more recent user turn.
		const turnId = this.turnMemory.begin(text, []);
		this.ctx.corrections = {
			sessionId: this.sessionId,
			userMessage: text,
		};
		const memory = text
			? await retrieveTurnMemory({ query: text, cwd: this.cwd, signal: this.ctx.signal })
			: null;
		if (this.closed) throw new Error("peer runtime is closed");
		const memoryIds = [...new Set((memory?.entries ?? []).flatMap((entry) =>
			typeof entry.id === "number" && Number.isInteger(entry.id) && entry.id > 0 ? [entry.id] : []))];
		this.turnMemory.attachMemory(turnId, memoryIds);
		return {
			turnId,
			memoryIds,
			sessionId: this.sessionId,
			peerId: this.peerId,
			actor: this.actor,
			cwd: this.cwd,
			workspaceIsolation: this.workspaceIsolation,
			workspaceBranch: this.workspaceBranch,
			workspaceBaseSha: this.workspaceBaseSha,
			model: this.model,
			permissionMode: this.permission.mode ?? "default",
			toolCount: this.exposedTools().length,
			memory: memory?.promptSection ?? "",
			runtimeContext: this.startupContext,
			inbox: this.channel.pendingMessages(),
		};
	}

	async completeTurn(turnId: string, summary: string, outcome: PeerTurnOutcome) {
		if (this.closed) throw new Error("peer runtime is closed");
		return this.turnMemory.complete(turnId, summary, outcome);
	}

	async callTool(name: string, input: Record<string, unknown>): Promise<ToolResultData> {
		if (this.closed) return { content: "peer runtime is closed", isError: true };
		const tool = this.registry.get(name);
		if (!tool || HIDDEN_PEER_TOOLS.has(tool.name)) {
			return { content: `Tool '${name}' is not exposed to external peers.`, isError: true };
		}
		const call: ToolCall = {
			id: `peer-${process.pid}-${++this.callSeq}-${randomUUID().slice(0, 8)}`,
			name: tool.name,
			input,
		};
		const preview = redactSecrets(toolPreview(call.name, call.input) ?? "").text;
		const diff = redactSecrets(toolDiff(call.name, call.input) ?? "").text;
		this.activity.toolStart({
			callId: call.id,
			name: call.name,
			...(preview ? { preview } : {}),
			...(diff ? { diff } : {}),
		});
		try {
			const gate = await this.runner.gate(call);
			if (!gate.approved) {
				const display = peerDisplayText(gate.result.content);
				this.activity.toolFinish(call.id, display, true);
				return gate.result;
			}
			const result = await this.runner.exec(call);
			const display = peerDisplayText(result.content);
			this.activity.toolFinish(call.id, display, result.isError === true);
			return result;
		} catch (error) {
			const message = redactSecrets(error instanceof Error ? error.message : String(error)).text;
			this.activity.toolFinish(call.id, message, true);
			return { content: message, isError: true };
		}
	}

	markClientSeen(): void {
		if (this.closed) return;
		this.channel.markClientSeen();
	}

	operatorInbox(): PeerOperatorMessage[] {
		if (this.closed) return [];
		return this.channel.pendingMessages();
	}

	replyToOperator(messageId: string, text: string, isError = false): void {
		if (this.closed) throw new Error("peer runtime is closed");
		this.channel.reply(messageId, text, isError);
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		await flushPendingMemory();
		this.activity.sessionEnd();
		this.channel.close();
		this.abort.abort(new Error("peer MCP session closed"));
		try {
			await this.hooks.run("SessionEnd", { reason: "peer_mcp_closed" });
		} catch {
			// best effort
		}
		try {
			saveSessionMeta(this.cwd, this.sessionId, { closedAt: Date.now() });
		} catch {
			// best effort
		}
		this.mcp.shutdown();
		this.lsp.shutdown();
		this.onDiagnostic(`[peer] closed session ${this.sessionId}`);
	}
}

export function peerToolDefinition(tool: Tool): {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
	annotations: { readOnlyHint: boolean };
} {
	return {
		name: tool.name,
		description: tool.description,
		inputSchema: tool.inputSchema,
		annotations: { readOnlyHint: tool.readOnly },
	};
}
