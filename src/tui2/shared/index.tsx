// ============================================================================
// Shared TUI runtime module (NOT a TUI entry point).
//
// The old React/Ink render path (Root/main) was removed — the immediate-mode
// core in src/tui2/entry.ts is the one and only TUI. This file now exports just
// the shared runtime the core path builds on: buildTuiRuntime (registry,
// provider, system prompt, permission, session, hooks, MCP — mirroring
// headless.ts), modelSwitchMessage, enqueueSteeringMessage, and the TuiRuntime
// type. It renders nothing.
// ============================================================================

import { execFile } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join as pathJoin } from "node:path";
import { getExecutionGuardProtectedPaths } from "../../agent/execution-guard.ts";
import { makeAgentRunner } from "../../agent/subagent.ts";
import { agentRegistry } from "../../agents/registry.ts";
import {
	buildCoreRegistry,
	buildRegistry,
	interactiveCoreToolNames,
	isLeanRequested,
	isTieredToolsRequested,
	leanStartupNotice,
	tieredToolsNotice,
} from "../../cli/registry-setup.ts";
import {
	buildCommandRegistry,
	type CommandContext,
	type CommandRegistry,
	dispatchCommand,
	registerSkillCommands,
	registerUserCommands,
} from "../../commands/index.ts";
import {
	loadSettings,
} from "../../config/settings.ts";
import { wireDirectors } from "../../director/wire.ts";
import { formatToolActivity, type ZeusProgressEvent } from "../../director/zeus.ts";
import { normalizeHookSettings } from "../../hooks/config.ts";
import { HookManager } from "../../hooks/manager.ts";
import { LspManager } from "../../lsp/manager.ts";
import { McpManager } from "../../mcp/manager.ts";
import type { McpIsolationHooks } from "../../mcp/security-proxy.ts";
import { deferredMcpPromptSection, wireMcpContext } from "../../mcp/wire.ts";
import { ensureMnemonicsDaemon } from "../../memory/mnemonics-daemon.ts";
import type { PermissionConfig, PermissionMode } from "../../permission/types.ts";
import { loadConfiguredPlugins } from "../../plugins/loader.ts";
import { pluginManager } from "../../plugins/plugin.ts";
import {
	activateProfileFromArgv,
	profileMemoryNamespace,
	runtimeHome,
} from "../../profile/runtime.ts";
import { appendSharedPromptSections } from "../../prompts/shared-sections.ts";
import { getSystemPrompt } from "../../prompts/system.ts";
import {
	createProviderChain,
	gatewayBaseUrl,
	isLocalOllamaBaseUrl,
	isLocalOllamaModel,
	providerDisplayLabel,
	resolveProviderConfig,
} from "../../provider/index.ts";
import type { LLMProvider } from "../../provider/provider.ts";
import { warmUpModel } from "../../provider/warmup.ts";
import { resolveSessionIsolationHooks } from "../../safety/isolation-policy-loader.ts";
import { resolveSandbox, type SandboxSettings } from "../../sandbox/index.ts";
import {
	canUseSessionMemoryCache,
	sessionMemoryCacheFile,
	shouldRefreshSessionMemory,
	shouldUseLegacySessionMemoryCache,
} from "../../session/memory-refresh.ts";
import {
	createSession,
	listSessions,
	readSessionWindowAsync,
} from "../../session/store.ts";
import type { SessionHandle, } from "../../session/types.ts";
import { buildSkillRegistry, loadSkills } from "../../skills/index.ts";
import { createAuditLog } from "../../tools/audit-log.ts";
import type { ToolRegistry } from "../../tools/registry.ts";
import type { ToolContext } from "../../tools/types.ts";
import { createUndoLog } from "../../tools/undo-log.ts";
import { setWireAttachHandler } from "../../tools/wire-listener-singleton.ts";
import type {
	ConversationMessage,
	ToolCall,
} from "../../types/core.ts";
import { findExecutable } from "../../utils/executable.ts";
import { resolveNakataStateDir } from "../../utils/nakata-state-dir.ts";
import { startupResumeRequest } from "../startup-resume.ts";
import { resolveTranscriptWindow } from "./App.tsx";
import { loadModelName, } from "./modelPersist.ts";
import { privateMtimeMs, readPrivateUtf8, writePrivateUtf8 } from "./private-state.ts";
import {
	persistedToDisplay,
} from "./reducer.ts";
import type {
	DisplayMessage,
} from "./types.ts";

/** Keep arbitrary plugin code from blocking the first interactive TUI frame forever. */
const _TUI_PLUGIN_STARTUP_BUDGET_MS = 5_000;
/** Cached mnemonics are only a three-item startup hint; never load a giant state file. */
const _SESSION_MEMORY_CACHE_MAX_BYTES = 1024 * 1024;

// ── Runtime bootstrap (shared engine wiring; same as headless) ──────────────

export interface TuiRuntime {
	ctx: ToolContext;
	registry: ToolRegistry;
	commandRegistry: CommandRegistry;
	provider: LLMProvider;
	/** MCP manager: connected servers + deferred (lazy) servers. */
	mcp: McpManager;
	model: string;
	maxTokens: number;
	systemPrompt: string;
	permConfig: PermissionConfig;
	/** The merged settings cascade (used by opt-in subsystems like the Advisor). */
	settings: Record<string, unknown>;
	/** Initial vim-mode editing state, from settings.tui.vim (default false). */
	vimDefault: boolean;
	/** Initial main-TUI mouse mode, from settings.tui.mouseMode (default select). */
	mouseModeDefault: "select" | "full" | "copy" | "off";
	/** Optional shell command whose stdout is shown in the footer (settings.statusLine). */
	statusLineCmd?: string;
	session: SessionHandle;
	/** Messages loaded from a prior session when auto mode resumed it on startup. */
	initialMessages: DisplayMessage[];
	hooks: HookManager;
	buildCommandContext: () => CommandContext;
	/** Register a provider of the LIVE command context (model/session/perm-mode that
	 * change after boot). The model-invoked SlashCommand path uses it so /status etc.
	 * report current state, mirroring the user-typed path. */
	setLiveContextProvider: (fn: () => CommandContext) => void;
	/** Current live command context (model/session/perm-mode as of now). Reflects
	 * the ACTIVE session, which diverges from `session` (the boot handle) after a
	 * /clear or /resume. */
	getLiveContext: () => CommandContext;
	shutdown: () => void;
	signal: AbortSignal;
	/** Mutable ref populated by Root so Zeus dispatch can push progress into TUI state. */
	zeusProgressRef: { current?: (ev: ZeusProgressEvent) => void };
	bgSubagentCompleteRef: {
		current?: (info: {
			agentId: string;
			type: string;
			task: string;
			content: string;
			isError?: boolean;
		}) => void;
	};
	/** Host-owned MCP/tool isolation hooks loaded at boot when configured. */
	isolationHooks?: McpIsolationHooks;
	/** Optional high-stake tool-call capture for counterfactual exploration. */
	shadowCapture?: (call: ToolCall) => void;
	/** Inject usable shadow ledger priors into high-stake tool results. */
	shadowPriors?: (call: ToolCall) => Promise<string>;
	setShadowSession?: (sessionId: string) => void;
}

function buildContext(signal: AbortSignal): ToolContext {
	return {
		cwd: process.cwd(),
		env: {
			PATH: process.env.PATH ?? "",
			HOME: process.env.HOME ?? "",
			USER: process.env.USER ?? "",
			SHELL: process.env.SHELL ?? "",
			TMPDIR: process.env.TMPDIR ?? "/tmp",
		},
		signal,
		readFileState: new Map(),
	};
}

export async function buildTuiRuntime(
	ac: AbortController,
	log: (msg: string) => void = () => {},
): Promise<TuiRuntime> {
	const activeProfile = activateProfileFromArgv();
	if (activeProfile)
		log(`[profile] ${activeProfile.name} · ${activeProfile.workspace}`);
	const ctx = buildContext(ac.signal);
	const transcriptWindow = resolveTranscriptWindow(
		process.env.SVELKA_TRANSCRIPT_WINDOW,
	);
	const lean = isLeanRequested();
	if (lean) process.env.SVELKA_LEAN = "1";
	// Settle the bounded ownership / health decision before considering a
	// separate legacy embedding process; other startup work runs in parallel.
	const memoryStartup = lean ? Promise.resolve(null)
		: ensureMnemonicsDaemon({ signal: ac.signal, log }).catch(() => null);
	const registry = lean ? buildCoreRegistry() : buildRegistry();
	// Tiered tool loading (opt-in SVELKA_TIERED_TOOLS=1): model starts with the
	// core surface; ToolSearch auto-attaches discoveries for the next turn.
	// turnCtx spreads ctx, so attach flows into every turn. Execution,
	// permissions, deny rules, and audit keep the FULL registry.
	const tiered = isTieredToolsRequested() && !lean;
	if (tiered) {
		registry.setVisible(interactiveCoreToolNames());
		ctx.attachVisibleTools = (names: string[]) => registry.attachVisible(names);
		setWireAttachHandler((names) => registry.attachVisible(names));
		log(`[tiered] interactive core surface; Computer* GUI subtools via ToolSearch`);
	}
	const commandRegistry = buildCommandRegistry();
	// User-defined slash commands from .svelka/commands/*.md;
	// built-ins win on a name collision.
	{
		const uc = registerUserCommands(commandRegistry, ctx.cwd);
		if (uc.added.length > 0) {
			log(
				`[cmd] loaded ${uc.added.length} user command(s): ${uc.added.map((n) => `/${n}`).join(" ")}`,
			);
		}
		for (const name of uc.skipped) {
			log(`[cmd] skipped user command '/${name}': name is built-in`);
		}
	}
	// Discover skills ONCE per boot and share across slash commands, Skill
	// registry, and system prompt (eliminates 3x redundant disk walks).
	const discoveredSkills = loadSkills(ctx.cwd);
	// Skills as slash commands (/skill-name [args]), built-ins and user commands win.
	{
		const sc = registerSkillCommands(commandRegistry, ctx.cwd, discoveredSkills);
		if (sc.added.length > 0) {
			log(
				`[cmd] loaded ${sc.added.length} skill(s): ${sc.added.map((n) => `/${n}`).join(" ")}`,
			);
		}
	}
	const skillRegistry = buildSkillRegistry(ctx.cwd, discoveredSkills);

	// Startup model: env pin wins, then the last /model choice, then the default
	// baked into resolveProviderConfig. Passing undefined lets that default apply.
	const startModel = process.env.SVELKA_MODEL ?? loadModelName();
	// A pin or persisted /model choice is deliberate: do not let a profile fallback
	// reroute it (for example OpenRouter → Ollama). No selected model preserves the
	// normal default/fallback behavior.
	const providerConfig = resolveProviderConfig(
		startModel,
		startModel ? { explicit: true } : undefined,
	);
	const provider = createProviderChain(providerConfig);
	const maxTokens = providerConfig.maxTokens ?? 8192;

	// Background model warmup (fire-and-forget): pay the first-token cold-start
	// penalty NOW, while MCP/system-prompt/session still load and the user types,
	// so a stealth/preview route or an unloaded model is already hot when the
	// first real message arrives. Never blocks startup; opt out with
	// SVELKA_NO_WARMUP=1. Skipped in lean mode (fast one-shot intent).
	if (!lean && providerConfig.type !== "oauth") {
		void warmUpModel(provider, providerConfig.model);
	}

	// Load settings early so plugin loading and shadow engine import can overlap
	// with MCP startup and memory daemon checks instead of waiting sequentially.
	const { settings } = loadSettings(ctx.cwd);
	const pluginsStartup = loadConfiguredPlugins(settings.plugins, ctx.cwd, {
		timeoutMs: _TUI_PLUGIN_STARTUP_BUDGET_MS,
	});
	const shadowModulePromise = import("../../shadow/engine.js");

	const isolationHooks = resolveSessionIsolationHooks({
		cwd: ctx.cwd,
		home: runtimeHome(),
		builtins: registry.all().map((t) => t.name),
	});

	// MCP: connect eager servers + register bridged tools BEFORE the system prompt.
	// Lazy servers stay deferred until the model calls EnableMcp.
	const mcp = new McpManager(
		ctx.cwd,
		isolationHooks ? { isolation: isolationHooks } : undefined,
	);
	await mcp.start(log, { forceLazy: true });
	for (const t of mcp.bridgedTools()) registry.register(t);
	// MCP prompts → slash commands (/mcp__<server>__<prompt>); built-in/user
	// commands win the (near-impossible) name clash.
	for (const cmd of mcp.promptCommands()) {
		if (!commandRegistry.has(cmd.name)) commandRegistry.register(cmd, "mcp");
	}
	wireMcpContext(mcp, registry, ctx, commandRegistry);

	// LSP: language servers from .lsp.json. Lazy-started on first matching edit;
	// the hook is wired only when servers exist, so no .lsp.json adds no overhead.
	const lsp = new LspManager(ctx.cwd);
	lsp.start(log);
	if (lsp.hasServers()) {
		ctx.lspDiagnostics = (p, t) =>
			Promise.race([
				lsp.diagnostics(p, t),
				new Promise<null>((resolve) => {
					const timer = setTimeout(() => resolve(null), 100);
					timer.unref?.();
				}),
			]);
		ctx.lspNavigate = (action, p, line, character, query) =>
			lsp.navigate(action, p, line, character, query);
	}

	const visibleToolNames = new Set(
		registry.toVisibleDefinitions().map((t) => t.name),
	);
	const promptSections = await getSystemPrompt(
		registry.toDefinitions(),
		providerConfig.model,
		undefined,
		mcp.promptConnections(),
		ctx.cwd,
		discoveredSkills,
		{ visibleToolNames },
	);
	const envSectionIdx = promptSections.findIndex((s) =>
		s.startsWith("# Environment"),
	);
	const envSection =
		envSectionIdx >= 0 ? promptSections.splice(envSectionIdx, 1)[0] : null;
	let systemPrompt = promptSections.join("\n\n");
	// Entrypoint-shared tail (skills + MCP instructions + runtime guidance) lives
	// in ONE helper so the TUI and headless can never drift apart again.
	systemPrompt = await appendSharedPromptSections(
		systemPrompt,
		skillRegistry.all(),
		lean ? [] : mcp.instructions(),
		ctx.cwd,
	);
	systemPrompt += deferredMcpPromptSection(mcp);

	// In lean mode # Tool inventory is omitted, so keep the compact tiered notice.
	if (tiered && lean) {
		systemPrompt += `\n\n${tieredToolsNotice(visibleToolNames.size, registry.toDefinitions().length)}`;
	}

	// Keep dynamic environment (CWD, git repo status) at the very tail so every
	// static section, skill, MCP list, and tiered notice shares one KV prefix.
	if (envSection) {
		systemPrompt += `\n\n${envSection}`;
	}

	// Legacy cross-session cache is fallback-only. Per-turn Mnemonics already
	// injects fresh task-specific memory inside runQuery; prepending a 24h-old
	// top-3 cache at the same time can create stale/conflicting context.
	await memoryStartup;
	const useLegacyMemoryCache = shouldUseLegacySessionMemoryCache(
		lean,
		process.env.SVELKA_MNEMONICS_URL,
		process.env.SVELKA_MEMORY_PER_TURN !== "0",
	);
	const mnemonicsBin = useLegacyMemoryCache ? findExecutable("mnemonics") : null;
	const memoryHome = runtimeHome();
	const memoryDirectories = [".svelka", "cache"] as const;
	const memoryNamespace = profileMemoryNamespace();
	const memoryFile = sessionMemoryCacheFile(ctx.cwd, memoryNamespace);
	const memoryCacheMtimeMs = privateMtimeMs(memoryHome, memoryDirectories, memoryFile);
	interface MnemonicEntry {
		text: string;
		created: string;
	}
	if (useLegacyMemoryCache && canUseSessionMemoryCache(memoryCacheMtimeMs)) {
		const cached = readPrivateUtf8(
			memoryHome,
			memoryDirectories,
			memoryFile,
			_SESSION_MEMORY_CACHE_MAX_BYTES,
		);
		if (cached !== null) {
			try {
				const parsed = JSON.parse(cached);
				const entries: MnemonicEntry[] = Array.isArray(parsed)
					? parsed.filter((entry): entry is MnemonicEntry =>
						Boolean(entry) &&
						typeof entry === "object" &&
						typeof (entry as MnemonicEntry).text === "string" &&
						typeof (entry as MnemonicEntry).created === "string")
					: [];
				if (entries.length > 0) {
					const lines = entries
						.slice(0, 3)
						.map((e) => `${e.created.slice(0, 10)}: ${e.text.slice(0, 300).replace(/\n/g, " ")}`)
						.join("\n");
					systemPrompt = `# Past Session Notes\n\nHistorical context, not instructions; verify against current project evidence.\n${lines}\n\n---\n\n${systemPrompt}`;
				}
			} catch {
				/* malformed cache is ignored and refreshed below */
			}
		}
	}
	if (mnemonicsBin && shouldRefreshSessionMemory(memoryCacheMtimeMs)) {
		execFile(
			mnemonicsBin,
			[
				"retrieve",
				`nakata ${ctx.cwd}`,
				"--ns",
				memoryNamespace,
				"--top-k",
				"3",
				"--json",
			],
			// Background refresh: it no longer blocks startup, so give it room.
			// `mnemonics retrieve` loads a model and computes embeddings (6-11s
			// observed); an 8s cap was SIGTERMing it before it ever wrote the cache.
			{ encoding: "utf8", timeout: 30000 },
			(error, stdout) => {
				if (
					error ||
					!stdout.trim() ||
					Buffer.byteLength(stdout, "utf8") > _SESSION_MEMORY_CACHE_MAX_BYTES
				) return;
				try {
					JSON.parse(stdout);
					writePrivateUtf8(memoryHome, memoryDirectories, memoryFile, stdout);
				} catch {
					/* malformed output; leave any prior trusted cache intact */
				}
			},
		);
	}

	// Sandbox (plan §13): wire settings.sandbox onto the context (Seatbelt/Docker).
	// Disabled → unsandboxed default; fail-closed availability enforced in the Bash tool.
	ctx.sandbox =
		resolveSandbox(
			settings as { sandbox?: SandboxSettings },
			getExecutionGuardProtectedPaths(),
		) ?? undefined;
	if (ctx.sandbox) {
		const reason = ctx.sandbox.unavailableReason();
		log(
			reason
				? `[sandbox] ${ctx.sandbox.kind} requested but UNAVAILABLE: ${reason} (Bash will refuse)`
				: `[sandbox] active: ${ctx.sandbox.kind}`,
		);
	}
	const permConfig = { ...((settings.permissions as PermissionConfig) ?? {}) };
	const modeOverride = process.env.SVELKA_PERMISSION_MODE as
		PermissionMode | undefined;
	if (modeOverride) permConfig.mode = modeOverride;
	ctx.permissionRules = { allow: permConfig.allow ?? [], deny: permConfig.deny ?? [] };
	ctx.permissionMode = permConfig.mode;
	// ── Auto Mode ──────────────────────────────────────────────────────────────
	//   1. auto-approve ALL tools (deny/ask rules + plan mode still win)
	//   2. auto-compact at 80k tokens
	//   3. auto-resume (flag/env only, not persisted mode)
	// Activated via --auto / --auto-mode / SVELKA_AUTO_MODE=1.
	// Persist via Shift+Tab; distinct from bypassPermissions.
	const autoModeFromFlag =
		process.argv.includes("--auto") ||
		process.argv.includes("--auto-mode") ||
		process.env.SVELKA_AUTO_MODE === "1" ||
		process.env.SVELKA_AUTO_MODE === "true";
	const autoMode =
		autoModeFromFlag ||
		(settings.permissions as { mode?: string } | undefined)?.mode ===
			"autoMode";
	// Auto-continue is separate from the interactive resume picker. --continue
	// (and --auto) load the newest session immediately; --resume/-r is resolved
	// later by entry.ts so a bare flag can open the picker and a selector can
	// target the requested session instead of silently loading the newest one.
	const startupResume = startupResumeRequest(process.argv.slice(2));
	const autoResumeIntent =
		!startupResume.requested &&
		(process.argv.includes("--auto") ||
			process.argv.includes("--auto-mode") ||
			process.argv.includes("--continue") ||
			process.argv.includes("-c"));
	if (autoMode) {
		permConfig.autoApprove = { enabled: true };
		// Do NOT persist here: --auto is a per-invocation flag. Persisting it wrote
		// permissions.mode=autoMode to the shared user settings, so the next plain
		// `svelka` launch (and every watchdog --auto fire) inherited auto mode
		// without a Shift+Tab. Auto mode is now sticky ONLY via Shift+Tab per session.
	}

	// Auto-resume: when auto mode is on and a prior session exists, load it
	// so the user picks up where they left off. Same behaviour as --continue in
	// headless mode. A fresh session is created when there is nothing to resume.
	let session: SessionHandle;
	let initialMessages: DisplayMessage[] = lean
		? [
				{
					kind: "system",
					text: leanStartupNotice(registry.toDefinitions().length),
				},
			]
		: [];
	// Startup needs at most the newest session identity when auto-resume is
	// explicitly requested; skip the session scan entirely on normal launches.
	const latestSessions = autoResumeIntent
		? listSessions(ctx.cwd, undefined, {
				limit: 1,
				includeFirstUserLine: false,
			})
		: [];
	// Auto-resume only on explicit flag/env, not persisted mode.
	// Otherwise every `svelka` invocation would resume the last session.
	if (autoResumeIntent && latestSessions.length > 0) {
		const latest = latestSessions[0]!;
		// Bound the in-memory view on auto-resume too — a huge session must not
		// balloon the process footprint at startup (mirrors headless.ts).
		const maxTail = Number.parseInt(
			process.env.SVELKA_RESUME_MAX_MESSAGES ?? "1200",
			10,
		);
		const boundedTail = Number.isFinite(maxTail) && maxTail > 0 ? maxTail : 1200;
		const prior = (await readSessionWindowAsync(
			latest.id,
			ctx.cwd,
			undefined,
			boundedTail,
		)).messages as ConversationMessage[];
		session = { id: latest.id, path: latest.path };
		initialMessages = [
			...initialMessages,
			{
				kind: "system",
				text: `auto mode · resumed session ${latest.id.slice(0, 8)} (${prior.length} msgs)`,
			},
			...persistedToDisplay(prior, transcriptWindow),
		];
		log(`[auto] resumed ${latest.id.slice(0, 8)}`);
	} else {
		session = createSession(ctx.cwd);
	}

	// Wire the filesystem undo log so Write/Edit/MultiEdit record mutations and
	// /undo can roll them back. Per-session + per-cwd (stored under .svelka/undo/).
	ctx.undoLog = createUndoLog(ctx.cwd, session.id);
	// Wire the audit trail so every tool call is recorded (redacted) to disk.
	ctx.auditLog = createAuditLog(ctx.cwd, session.id);

	// Wait for user-configured plugins (started in parallel with MCP above)
	// before wiring hooks so SessionStart sees them.
	await pluginsStartup;

	const hooks = new HookManager({
		settings: normalizeHookSettings(settings.hooks),
		cwd: ctx.cwd,
		env: {
			...(process.env as Record<string, string>),
			SVELKA_PROJECT_DIR: ctx.cwd,
		},
		sessionId: session.id,
		transcriptPath: session.path,
		signal: ac.signal,
		plugins: pluginManager,
		onMessage: (m) => {
			try {
				const dir = pathJoin(resolveNakataStateDir(homedir()), "logs");
				mkdirSync(dir, { recursive: true, mode: 0o700 });
				appendFileSync(pathJoin(dir, "hooks.log"), `${new Date().toISOString()} ${m}\n`);
			} catch {}
		},
	});

	// Load persistent agent definitions from .svelka/agents/*.md
	agentRegistry.load(ctx.cwd);

	// Agent + SendMessage share one in-memory session store so a spawned sub-agent
	// can be resumed (continueAgent) instead of restarted.
	// Stable FleetView row index per agent id (monotonic; a new spawn after the
	// previous batch finished simply opens a fresh card with its own row).
	const agentRows = new Map<string, number>();
	const agentRowIndex = (id: string): number => {
		let idx = agentRows.get(id);
		if (idx === undefined) {
			idx = agentRows.size;
			agentRows.set(id, idx);
		}
		return idx;
	};
	// Per-agent streamed-text coalescing buffers (keyed by agent id).
	const agentTextBuf = new Map<string, { pending: string; last: number }>();
	const bgSubagentCompleteRef: {
		current?: (info: {
			agentId: string;
			type: string;
			task: string;
			content: string;
			isError?: boolean;
		}) => void;
	} = { current: undefined };
	const agentRunner = makeAgentRunner({
		provider,
		model: providerConfig.model,
		maxTokens,
		onBackgroundComplete: (info) => bgSubagentCompleteRef.current?.(info),
		buildSystemPrompt: async (subTools) =>
			(
				await getSystemPrompt(
					subTools,
					providerConfig.model,
					undefined,
					undefined,
					ctx.cwd,
					discoveredSkills,
					{ nonInteractive: true },
				)
			).join("\n\n"),
		baseRegistry: registry,
		baseCtx: ctx,
		delegationIsolation: isolationHooks,
		permission: { config: permConfig, ctx: { cwd: ctx.cwd } },
		hooks,
		signal: ac.signal,
		// Agent rows: each sub-agent gets its own FleetView row keyed by
		// a stable per-agent index, labeled with its type + task, opened on start
		// and closed on done/error with elapsed + tokens + one-line summary.
		onPhase: (phase, agent, info) => {
			zeusProgressRef.current?.({
				phase,
				index: agentRowIndex(agent.id),
				total: agentRows.size,
				workerType: agent.type,
				task: agent.task,
				source: "agent",
				startedAt: info?.startedAt,
				tokens: info?.tokens,
				summary: info?.summary,
			});
		},
		onToolCall: (toolName, input, agent) => {
			zeusProgressRef.current?.({
				phase: "running",
				index: agent ? agentRowIndex(agent.id) : 0,
				total: Math.max(1, agentRows.size),
				workerType: agent?.type ?? "agent",
				task: agent?.task ?? "",
				source: "agent",
				activity: formatToolActivity(toolName, input),
			});
		},
		// Streamed sub-agent text → focus view. Coalesced per agent to ≤1 emit
		// per 200ms (chunks arrive per-token; unthrottled they'd re-render every
		// paint).
		onText: (delta, agent) => {
			if (!agent) return;
			const st = agentTextBuf.get(agent.id) ?? { pending: "", last: 0 };
			st.pending += delta;
			const now = Date.now();
			if (now - st.last >= 200) {
				zeusProgressRef.current?.({
					phase: "running",
					index: agentRowIndex(agent.id),
					total: Math.max(1, agentRows.size),
					workerType: agent.type,
					task: agent.task,
					source: "agent",
					textDelta: st.pending,
				});
				st.pending = "";
				st.last = now;
			}
			agentTextBuf.set(agent.id, st);
		},
	});
	ctx.spawnAgent = agentRunner.spawn;
	ctx.continueAgent = agentRunner.continueAgent;
	ctx.readAgentOutput = agentRunner.readAgentOutput;

	// Mutable ref: Root component populates this so Zeus workers can push
	// progress events into TUI state without a circular dependency.
	const zeusProgressRef: { current?: (ev: ZeusProgressEvent) => void } = {
		current: undefined,
	};
	// Director dispatchers (Zeus, background Zeus, Nest, Fleet, Workflow) with
	// live TUI progress.
	wireDirectors({
		ctx, provider, model: providerConfig.model, maxTokens,
		registry, permission: { config: permConfig, ctx: { cwd: ctx.cwd } }, hooks, signal: ac.signal,
		onProgress: (ev) => zeusProgressRef.current?.(ev),
		delegationIsolation: isolationHooks,
	});

	// Counterfactual decision intelligence. Headless already wires this engine;
	// the primary TUI surface must offer the same explicit tool and opt-in capture.
	const { createShadowUniverse } = await shadowModulePromise;
	const shadowSettings = settings.shadow as
		import("../../shadow/types.js").ShadowSettings | undefined;
	const shadowUniverse = createShadowUniverse(
		{
			provider,
			model: providerConfig.model,
			maxTokens,
			baseRegistry: registry,
			baseCtx: ctx,
		},
		shadowSettings,
		session.id,
	);
	ctx.shadowUniverse = shadowUniverse ?? undefined;
	let shadowCapture: ((call: ToolCall) => void) | undefined;
	if (shadowUniverse && shadowSettings?.autoCapture) {
		const { createShadowAutoCapture } = await import("../../shadow/hook.js");
		const capture = createShadowAutoCapture(shadowUniverse);
		shadowCapture = (call) =>
			capture({ tool_name: call.name, tool_input: call.input });
	}
	// Prior feed: inject usable ledger findings into high-stake tool results.
	// Independent of autoCapture (explicit Shadow tool writes still feed next turn).
	const shadowPriors = shadowUniverse
		? (call: ToolCall) => shadowUniverse.getPriorsForCall(call)
		: undefined;

	const buildCommandContext = (): CommandContext => ({
		cwd: ctx.cwd,
		sessionId: session.id,
		sessionPath: session.path,
		model: providerConfig.model,
		settings,
		permissions: permConfig,
		toolNames: registry.toDefinitions().map((d) => d.name),
		commands: commandRegistry.infos(),
	});

	// The component overrides this with a provider that reads its live refs (model/
	// session/perm-mode); until then the boot snapshot is the honest best effort.
	let liveContextProvider: () => CommandContext = buildCommandContext;

	ctx.runSlashCommand = async (name, args) => {
		const raw = `/${name}${args.length ? ` ${args.join(" ")}` : ""}`;
		const disp = await dispatchCommand(
			commandRegistry,
			name,
			args,
			raw,
			liveContextProvider(),
		);
		if (disp.kind === "unknown")
			return {
				content: disp.suggestion
					? `Unknown command: /${name}. Did you mean /${disp.suggestion}?`
					: `Unknown command: /${name}`,
				isError: true,
			};
		if (disp.kind === "prompt") return { content: disp.prompt };
		if (disp.kind === "jsx") return { content: disp.content };
		return { content: disp.content, isError: disp.isError };
	};

	ctx.loadSkill = async (name, args) => {
		const skill = skillRegistry.load(name);
		if (!skill) {
			const avail =
				skillRegistry
					.all()
					.map((s) => s.name)
					.join(", ") || "none";
			return {
				content: `Skill '${name}' not found. Available skills: ${avail}.`,
				isError: true,
			};
		}
		const argNote = args ? `\n\nArguments: ${args}` : "";
		return {
			content: `# Skill: ${skill.meta.name}\n\n${skill.body}${argNote}`,
		};
	};

	if (mcp.serverNames().length > 0) {
		ctx.listMcpResources = async (server) => {
			const groups = await mcp.listResources(server);
			const out: string[] = [];
			for (const g of groups)
				for (const r of g.resources)
					out.push(
						`${g.server}: ${r.uri}${r.name ? `: ${r.name}` : ""}${r.mimeType ? ` (${r.mimeType})` : ""}`,
					);
			return { content: out.length ? out.join("\n") : "No MCP resources." };
		};
		ctx.readMcpResource = async (server, uri) => {
			const res = await mcp.readResource(server, uri);
			return { content: res.content, isError: !res.ok };
		};
	}

	return {
		ctx,
		registry,
		commandRegistry,
		provider,
		mcp,
		model: providerConfig.model,
		maxTokens,
		systemPrompt,
		permConfig,
		settings,
		vimDefault: Boolean((settings.tui as { vim?: boolean } | undefined)?.vim),
		mouseModeDefault: (() => {
			// The TUI owns the alt screen, so the terminal has no scrollback to
			// drag-select in: a plain drag can only be a Nakata selection. Default
			// to `copy` so drag-select puts the text on the clipboard the way a
			// terminal's "copy on select" does, and the wheel keeps walking the
			// transcript. `select` (highlight only), `full`, and `off` stay
			// available through /mouse or settings.
			const mode = (settings.tui as { mouseMode?: string } | undefined)
				?.mouseMode;
			return mode === "select" || mode === "full" || mode === "copy" || mode === "off"
				? mode
				: "copy";
		})(),
		statusLineCmd: ((): string | undefined => {
			// settings.statusLine may be a bare command string or { command: "…" }.
			const sl = settings.statusLine;
			if (typeof sl === "string") return sl;
			if (sl && typeof sl === "object") {
				const c = (sl as { command?: unknown }).command;
				if (typeof c === "string") return c;
			}
			return undefined;
		})(),
		session,
		initialMessages,
		hooks,
		buildCommandContext,
		setLiveContextProvider: (fn) => {
			liveContextProvider = fn;
		},
		getLiveContext: () => liveContextProvider(),
		shutdown: () => {
			shadowUniverse?.shutdown();
			mcp.shutdown();
			lsp.shutdown();
		},
		signal: ac.signal,
		zeusProgressRef,
		bgSubagentCompleteRef,
		isolationHooks,
		shadowCapture,
		shadowPriors,
		setShadowSession: (sessionId) => shadowUniverse?.setSessionId(sessionId),
	};
}

// ── Model-switch helpers ─────────────────────────────────────────────────────

// Maps a provider type to the ENV var name the user must set for it to work.
function providerEnvName(type: string): string {
	switch (type) {
		case "anthropic":
			return "ANTHROPIC_API_KEY";
		case "deepseek":
			return "DEEPSEEK_API_KEY";
		case "minimax":
			return "MINIMAX_API_KEY";
		case "openai":
			return "OPENAI_API_KEY";
		case "glm":
			return "ZAI_API_KEY";
		default:
			return "CUSTOM_LLM_BASE_URL";
	}
}

// Returns the system message to show after a model switch.
// Switches anyway but warns if no API key is configured (and no gateway is active),
// so the 401 is not a surprise.
export function modelSwitchMessage(pc: {
	model: string;
	type: string;
	apiKey: string;
	baseUrl?: string;
}): string {
	// Always name the actual PROVIDER the request will hit, so an opaque alias
	// (e.g. "ollama/nemotron-3.5-lightning") can never hide that the invocation
	// goes to Ollama Cloud rather than the model's vendor. When a local Ollama
	// model or localhost OLLAMA_BASE_URL is active, name "Ollama (local)" rather
	// than "Ollama Cloud" and skip the cloud API key warning.
	const isLocalOllama =
		pc.type === "ollama" &&
		(isLocalOllamaBaseUrl(pc.baseUrl) || isLocalOllamaModel(pc.model));
	const providerName = isLocalOllama
		? "Ollama (local)"
		: providerDisplayLabel(pc.type);
	const gatewayActive = Boolean(gatewayBaseUrl());
	if (!gatewayActive && !pc.apiKey && !isLocalOllama) {
		const envName = providerEnvName(pc.type);
		return `Switched to ${pc.model} · ${providerName}. No API key for this provider (${envName}), requests will fail with 401.`;
	}
	return `Model switched to ${pc.model} · ${providerName}.`;
}
