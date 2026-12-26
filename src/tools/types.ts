// Svelka tool CONTRACT, the plug-in interface every concrete tool implements.
// Non-destructive: the engine stays untouched; tools wire in via ToolRegistry.

import type { McpIsolationHooks } from "../mcp/security-proxy.ts";
import type { UndoLog } from "./undo-log.ts";
import type { AuditLog } from "./audit-log.ts";
import type { VerificationScope } from "../agent/verification-receipts.ts";
import type { PermissionMode } from "../permission/types.ts";

/**
 * Shared execution context passed to every tool.execute() call.
 * readFileState enables read-before-edit enforcement: a tool that edits a file
 * checks that the file was read in this session before writing.
 */
export interface ToolContext {
	/** Conversation ownership for the structured task list. */
	taskSessionId?: string;
	/** Conversation ownership for durable parallel work. */
	swarmSessionId?: string;
	/** Absolute path of the working directory for this agent session. */
	cwd: string;
	/** Snapshot of relevant env vars (e.g. PATH, HOME). Never the full process.env. */
	env: Record<string, string>;
	/** Optional AbortSignal from the outer agent runner for cooperative cancellation. */
	signal?: AbortSignal;
	/** Optional per-call signal asking a still-running tool to detach to the
	 *  background instead of being cancelled. Distinct from `signal`: that one
	 *  means stop/kill, this one means keep running, just stop blocking the
	 *  turn. Only Bash currently honours it (see background-requests.ts). */
	backgroundSignal?: AbortSignal;
	/** User message preemption of status waits. Aborting this signal never kills
	 * the external process; BashOutput returns its current snapshot immediately. */
	steeringSignal?: AbortSignal;
	/**
	 * Optional live-output sink. Tools that produce streaming output (Bash,
	 * repl, background shells) call this as chunks arrive so the TUI can show
	 * partial output before the tool finishes and its sealed result returns.
	 * Best-effort: must never throw; the display layer bounds what it keeps.
	 */
	onPartial?: (chunk: string) => void;
	/**
	 * Tracks files read during this session.
	 * Key: absolute file path.
	 * Value: { content, timestamp } at read time.
	 * Edit/Write tools must verify a key exists before mutating the file.
	 */
	readFileState: Map<string, { content: string; timestamp: number }>;
	/**
	 * Tracks range-aware file reads for duplicate-read suppression.
	 * Key: `${stateKey(filePath)}:${mtimeMs}:${lineOffset}:${limitLines}`
	 */
	readRangeState?: Set<string>;
	/**
	 * Optional filesystem undo log, wired by the entrypoint. When present,
	 * Write/Edit/MultiEdit record each mutation so /undo can roll it back.
	 */
	undoLog?: UndoLog;
	/**
	 * Optional audit trail, wired by the entrypoint. When present, every tool
	 * call is recorded (redacted) to <cwd>/.svelka/audit/<sessionId>.jsonl.
	 */
	auditLog?: AuditLog;
	/**
	 * Optional sub-agent spawner, wired by the entrypoint. The Agent tool calls
	 * this to run a nested agent (it runs a fresh runQuery). Absent
	 * inside a sub-agent's own context (sub-agents cannot spawn sub-agents).
	 */
	spawnAgent?: (args: {
		/** Host-only isolation envelope; never part of model input. */
		delegationIsolation?: McpIsolationHooks;
		/** Host-only observation capability; not in the Agent tool schema. */
		verificationScope?: VerificationScope;
		signal?: AbortSignal;
		readOnly?: boolean;
		prompt: string;
		description?: string;
		subagentType?: string;
		allowedTools?: string[];
		disallowedTools?: string[];
		agentInstructions?: string;
		isolation?: "inline" | "background";
		model?: string;
		/** Optional working-directory override (e.g., an isolated git worktree for parallel Swarm writes). */
		cwd?: string;
	}) => Promise<{ content: string; isError?: boolean; agentId?: string }>;
	/**
	 * Optional sub-agent CONTINUATION, wired by the same entrypoint that wires
	 * spawnAgent and sharing its in-memory session store. The SendMessage tool
	 * calls this with an agentId returned by a prior spawnAgent: it resumes that
	 * exact sub-agent (same system prompt, tool set, and read-file state) with a
	 * new user message appended to its conversation. Absent inside a sub-agent's
	 * own context (sub-agents cannot continue other sub-agents).
	 */
	continueAgent?: (args: {
		agentId: string;
		prompt: string;
		model?: string;
	}) => Promise<{ content: string; isError?: boolean }>;
	/**
	 * Optional Director-Zeus dispatch, wired by the entrypoint. The Zeus tool calls
	 * this to run a batch of read-only worker agents IN PARALLEL (each with a
	 * minimal prompt + restricted toolset) and returns one aggregated report.
	 * Absent inside a sub-agent / Zeus context (workers cannot dispatch Zeus).
	 */
	dispatchZeus?: (
		tasks: { type: string; task: string }[],
		options?: { workerTimeoutMs?: number; signal?: AbortSignal; onSessionId?: (id: string) => void },
	) => Promise<{ content: string; isError?: boolean }>;
	/**
	 * Optional background Zeus dispatch (DISPATCH EARLY, JOIN LATE). Starts the
	 * same read-only worker fan-out but returns a session handle IMMEDIATELY
	 * so the main agent keeps working (ZEUS_RUNNING != MAIN_AGENT_BLOCKED).
	 * Join with joinZeus when the next step genuinely needs the results.
	 * Absent inside sub-agent / Zeus contexts (workers cannot dispatch).
	 */
	dispatchZeusBackground?: (
		tasks: { type: string; task: string }[],
		options?: { signal?: AbortSignal },
	) => { sessionId: string; total: number };
	/** Await a background Zeus session started via dispatchZeusBackground. */
	joinZeus?: (
		sessionId: string,
	) => Promise<{ content: string; isError?: boolean }>;
	/**
	 * Optional Director-Nest dispatch, wired by the entrypoint. The Nest tool calls
	 * this to run workers that CAN themselves spawn child workers (recursive tree
	 * dispatch). Each worker gets a minimal prompt + restricted toolset. Absent
	 * in contexts where recursive dispatch is not available.
	 */
	dispatchNest?: (
		tasks: { type: string; task: string }[],
	) => Promise<{ content: string; isError?: boolean }>;
	/** Fleet dispatch (Fugu-style): auto-decompose goal, parallel workers,
	 *  programmatic merge. Router model never answers, only routes. */
	dispatchFleet?: (
		goal: string,
	) => Promise<{ content: string; isError?: boolean }>;
	/** Workflow runtime: execute JS workflow scripts.
	 *  Script gets agent()/parallel()/pipeline()/phase()/log()/args/budget. */
	dispatchWorkflow?: (
		script: string,
		args?: Record<string, unknown>,
	) => Promise<{ content: string; isError?: boolean }>;
	/**
	 * Optional correction-learning context, wired by the entrypoint. The
	 * RememberPreference tool needs the session id for two-session promotion and
	 * uses onNotice to surface "✓ Preference saved/learned" to the user.
	 * Absent in contexts without a persistent session (the tool then declines).
	 */
	corrections?: {
		sessionId: string;
		/** User-authored text before hooks, files, or compiled context are appended. */
		userMessage?: string;
		home?: string;
		onNotice?: (message: string) => void;
	};
	/**
	 * Optional interactive-input capability, wired by the entrypoint. The
	 * AskUserQuestion tool uses it; absent in headless/CI runs (the tool then
	 * falls back to the first option).
	 */
	askUser?: (q: {
		question: string;
		header?: string;
		options: { label: string; description?: string }[];
		multiSelect?: boolean;
	}) => Promise<string[]>;
	/**
	 * Optional host round-trip, wired only when a desktop host drives the CLI
	 * over stream-json. The ComputerUse tool needs it because screen capture
	 * and input injection run inside the signed .app, not the CLI process.
	 */
	hostRequest?: (kind: string, payload: Record<string, unknown>) => Promise<unknown>;
	/** Effective permission allow/deny rules, for tools that gate on content the engine cannot see up front. */
	permissionRules?: { allow: string[]; deny: string[] };
	/** Active session permission mode (e.g. bypassPermissions, dontAsk, plan). */
	permissionMode?: PermissionMode;
	/**
	 * Optional side preview panel capability, wired by the TUI entrypoint.
	 * The Preview tool uses it to open, update, or close the live right panel
	 * for reports, markdown, HTML, PDF, CSV, or images.
	 */
	preview?: (req: {
		action: "open" | "close";
		path?: string;
		mode?: "preview" | "chart" | "source";
	}) => Promise<string>;
	/**
	 * Optional follow-up suggestion capability, wired by the entrypoint.
	 * The Suggestions tool uses it to present clickable follow-up
	 * prompts to the user. When the user selects one, it is injected as
	 * the next user message (queued for the next turn boundary).
	 * Absent in headless/CI runs (the tool then returns the selection
	 * without injecting).
	 */
	suggestions?: (options: {
		followups: { prompt: string; label: string }[];
	}) => Promise<{ selected: string; injected: boolean }>;
	/**
	 * Optional slash-command dispatch, wired by the entrypoint. The SlashCommand
	 * tool uses it to run a (user-allow-listed) command and return its text.
	 * Absent inside contexts that don't expose commands (e.g. some sub-agents).
	 */
	runSlashCommand?: (
		name: string,
		args: string[],
	) => Promise<{ content: string; isError?: boolean }>;
	/**
	 * Optional skill loader, wired by the entrypoint. The Skill tool uses it to
	 * load a discovered skill's instruction body and return it to the model.
	 * Absent in contexts that don't expose skills.
	 */
	loadSkill?: (
		name: string,
		args?: string,
	) => Promise<{ content: string; isError?: boolean }>;
	/**
	 * Optional sub-agent output reader, wired by the entrypoint alongside
	 * spawnAgent/continueAgent (shares their in-memory session store). The Read
	 * tool's agent:// scheme uses it to pull a spawned sub-agent's last output by
	 * id. Absent inside a sub-agent's own context. Synchronous: a map lookup.
	 */
	readAgentOutput?: (id: string) => ToolResultData;
	/**
	 * Optional MCP resource listing, wired by the entrypoint when MCP servers are
	 * connected. The ListMcpResources tool uses it. Absent with no MCP servers.
	 */
	listMcpResources?: (
		server?: string,
	) => Promise<{ content: string; isError?: boolean }>;
	/**
	 * Optional MCP resource read, wired by the entrypoint. The ReadMcpResource
	 * tool uses it to read one resource from a named server.
	 */
	readMcpResource?: (
		server: string,
		uri: string,
	) => Promise<{ content: string; isError?: boolean }>;
	/**
	 * Catalog of every registered tool (name + description), injected by
	 * makeExecuteTool so the ToolSearch tool can discover tools without a separate
	 * wiring step. Absent only if a tool is executed outside makeExecuteTool.
	 */
	toolCatalog?: { name: string; description: string }[];
	/**
	 * Attach tool names to the model-visible set (tiered loading). Wired by
	 * the entrypoint when SVELKA_TIERED_TOOLS=1; ToolSearch calls this with
	 * its matches so discovered tools are offered as full schemas starting
	 * with the next provider turn. Absent → tiering off, everything visible.
	 */
	attachVisibleTools?: (names: string[]) => void;
	/**
	 * Connect a deferred (lazy) MCP server mid-session and register its tools.
	 * Wired by the entrypoint (headless/TUI) when McpManager is present. The
	 * EnableMcp tool calls this; absent in sub-agents that do not own MCP.
	 */
	enableMcp?: (server: string) => Promise<ToolResultData>;
	/**
	 * Names of configured-but-not-yet-connected MCP servers. ToolSearch uses this
	 * so the model can discover deferred servers without paying their schema cost.
	 */
	deferredMcpServers?: () => string[];
	/**
	 * Optional sandbox spec, wired by the entrypoint from settings.sandbox. When
	 * present, the shell tool (and background spawner) run the command confined via
	 * this spec. Absent → commands run in the host's native shell, unsandboxed
	 * (the default). See src/sandbox.
	 */
	sandbox?: import("../sandbox/index.ts").SandboxSpec;
	/**
	 * Optional post-edit diagnostics, wired by the entrypoint when language servers
	 * are configured (`.lsp.json`). The Edit/Write/MultiEdit tools call it with a
	 * just-written file's absolute path and new content, and append the returned
	 * block (errors/warnings) to their result so the model sees them immediately.
	 * Returns null when there is nothing to report. Absent → no LSP, edits unchanged.
	 */
	lspDiagnostics?: (absPath: string, newText: string) => Promise<string | null>;
	/**
	 * Optional LSP navigation, wired by the entrypoint when language servers are
	 * available. The LSP tool calls it to answer definition / references / hover /
	 * documentSymbol / workspaceSymbol queries. `line`/`character` are ZERO-based
	 * (LSP convention); `query` carries the name to search for workspaceSymbol
	 * (positionless). Absent → no LSP, the tool reports it is unavailable.
	 */
	lspNavigate?: (
		action:
			| "definition"
			| "references"
			| "hover"
			| "documentSymbol"
			| "workspaceSymbol",
		absPath: string,
		line: number,
		character: number,
		query?: string,
	) => Promise<string>;
	/**
	 * Optional Shadow Universe engine for counterfactual exploration.
	 * Wired by the entrypoint when shadow settings are enabled. The Shadow tool
	 * calls this to spawn sandboxed sub-agents exploring "what-if" scenarios.
	 * Absent when shadow engine is disabled or unavailable.
	 */
	shadowUniverse?: import("../shadow/engine.js").ShadowUniverse;
}

/** What a tool.execute() call must return. */
export interface ToolResultData {
	/** String content shown to the model as the tool result. */
	content: string;
	images?: import("../types/core.ts").ImageContent[];
	/** When true, the model sees this as a tool error (not a successful result). */
	isError?: boolean;
}

/**
 * The interface every concrete Svelka tool must implement.
 * name + description + inputSchema are sent verbatim to the model.
 */
export interface Tool {
	/** Unique identifier; must match what the model will call. */
	name: string;
	/** Human/model-readable purpose statement. */
	description: string;
	/**
	 * JSON Schema (draft-07 compatible) describing the tool's input object.
	 * Sent to the provider as-is, no runtime transformation.
	 */
	inputSchema: Record<string, unknown>;
	/**
	 * When true, the tool makes no writes to the filesystem or external systems.
	 * Consumers may use this to gate permission prompts.
	 */
	readOnly: boolean;
	/**
	 * When true, this tool is safe to execute CONCURRENTLY with other
	 * concurrency-safe tools issued in the same turn. This is STRICTER than
	 * `readOnly`: a tool may be read-only for permission purposes yet still be
	 * concurrency-UNSAFE, e.g. AskUserQuestion (drives an interactive prompt),
	 * Enter/ExitPlanMode (mutate the GLOBAL permission mode), SlashCommand/Skill
	 * (arbitrary side effects). Those keep `readOnly: true` but MUST NOT set this
	 * flag. Set it only on pure reads of local/process state with no user
	 * interaction and no global mutation. Default (unset) = serial, the fail-safe;
	 * the engine overlaps a call ONLY when its tool has `concurrencySafe === true`.
	 */
	concurrencySafe?: boolean;
	/**
	 * When true, this tool may be granted to a Zeus/Nest worker (a restricted,
	 * mechanical sub-agent; see director/profiles.ts). Default (unset) = false,
	 * NOT eligible. This is an explicit opt-in whitelist, not a denylist: a new
	 * tool that never sets this flag is automatically unavailable to Zeus/Nest,
	 * so forgetting to classify a tool fails closed instead of leaking it in.
	 * Only set true on tools that are safe for a worker with no conversation
	 * memory, no user interaction, and (per profile) no write/orchestration
	 * capability: e.g. Grep, Glob, Read, Bash, WebSearch, WebFetch, Nest.
	 */
	zeusEligible?: boolean;
	/**
	 * Execute the tool with validated input and a session context.
	 * The registry dispatcher wraps this in a try/catch; tools may throw freely.
	 */
	execute(
		input: Record<string, unknown>,
		ctx: ToolContext,
	): Promise<ToolResultData>;
}
