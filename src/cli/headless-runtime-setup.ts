// Post-fast-path headless runtime wiring extracted from src/cli/headless.ts:
// tool surface & visibility filtering, plugin/hook initialization, Shadow
// Universe wiring, and SlashCommand / Skill ToolContext helpers.

import type { BotPolicy } from "../bots/scope.ts";
import {
	type CommandContext,
	type CommandRegistry,
	dispatchCommand,
} from "../commands/index.ts";
import type { Settings } from "../config/settings.ts";
import { normalizeHookSettings } from "../hooks/config.ts";
import { HookManager } from "../hooks/manager.ts";
import { LspManager } from "../lsp/index.ts";
import { McpManager } from "../mcp/index.ts";
import type { McpIsolationHooks } from "../mcp/security-proxy.ts";
import { wireMcpContext } from "../mcp/wire.ts";
import type { PermissionConfig } from "../permission/types.ts";
import { loadConfiguredPlugins } from "../plugins/loader.ts";
import { pluginManager } from "../plugins/plugin.ts";
import type { LLMProvider } from "../provider/provider.ts";
import { getExecutionGuardProtectedPaths } from "../agent/execution-guard.ts";
import { resolveSandbox, type SandboxSettings } from "../sandbox/index.ts";
import type { SkillRegistry } from "../skills/index.ts";
import { developmentToolAllowed } from "../tools/development-boundary.ts";
import { ToolRegistry } from "../tools/registry.ts";
import type { ToolContext } from "../tools/types.ts";
import { setWireAttachHandler } from "../tools/wire-listener-singleton.ts";
import type { ToolCall } from "../types/core.ts";
import { applyBotPolicy, type resolvePermissionFlags } from "./headless-options.ts";
import {
	resolveHeadlessPermissionConfig,
	unusableToolNames,
} from "./headless-permissions.ts";
import {
	buildCoreRegistry,
	buildLazyFullRegistry,
	isTieredToolsRequested,
	leanStartupNotice,
	minimalEagerToolNames,
	parseToolProfile,
	resolveToolProfileNames,
	tieredToolsNotice,
	type ToolProfileName,
} from "./registry-setup.ts";

export interface BuildHeadlessToolSurfaceOptions {
	lean: boolean;
	developmentChild: boolean;
	permFlags: ReturnType<typeof resolvePermissionFlags>;
	ctx: ToolContext;
	toolProfile?: ToolProfileName;
	writeStderr?: (chunk: string) => void;
}

export interface HeadlessToolSurface {
	registry: ToolRegistry;
	tiered: boolean;
	unusableTools: Set<string>;
}

/**
 * Construct the headless ToolRegistry, apply development-child boundary
 * filtering, tiered visibility, and permission-flag unusable-tool trimming.
 */
export function buildHeadlessToolSurface(
	opts: BuildHeadlessToolSurfaceOptions,
): HeadlessToolSurface {
	const writeStderr = opts.writeStderr ?? ((chunk: string) => process.stderr.write(chunk));
	const baseRegistry = opts.lean ? buildCoreRegistry() : buildLazyFullRegistry();
	const registry = opts.developmentChild ? new ToolRegistry() : baseRegistry;
	if (opts.developmentChild) {
		for (const tool of baseRegistry.all()) {
			if (developmentToolAllowed(tool.name)) registry.register(tool);
		}
	}
	if (opts.lean) {
		writeStderr(`[lean] ${leanStartupNotice(registry.toDefinitions().length)}\n`);
	}
	const explicitProfile =
		opts.toolProfile ?? parseToolProfile(process.env.NAKATA_TOOL_PROFILE ?? process.env.SVELKA_TOOL_PROFILE);
	let tiered = !opts.lean || isTieredToolsRequested();
	if (explicitProfile) {
		const profileNames = resolveToolProfileNames(explicitProfile);
		if (profileNames === null) {
			registry.clearVisible();
			tiered = false;
		} else {
			registry.setVisible(profileNames);
			tiered = true;
			opts.ctx.attachVisibleTools = (names: string[]) => registry.attachVisible(names);
			setWireAttachHandler((names) => registry.attachVisible(names));
			writeStderr(
				`[tiered] profile=${explicitProfile} · ${tieredToolsNotice(registry.toVisibleDefinitions().length, registry.toDefinitions().length)}\n`,
			);
		}
	} else if (tiered) {
		registry.setVisible(minimalEagerToolNames());
		opts.ctx.attachVisibleTools = (names: string[]) => registry.attachVisible(names);
		setWireAttachHandler((names) => registry.attachVisible(names));
		writeStderr(
			`[tiered] ${tieredToolsNotice(registry.toVisibleDefinitions().length, registry.toDefinitions().length)}\n`,
		);
	}
	const unusableTools = unusableToolNames(
		registry.toDefinitions().map((d) => d.name),
		opts.permFlags,
	);
	if (unusableTools.size > 0) {
		registry.setVisible(
			registry
				.toVisibleDefinitions()
				.map((d) => d.name)
				.filter((n) => !unusableTools.has(n)),
		);
	}
	return { registry, tiered, unusableTools };
}

export interface SetupHeadlessHooksAndPluginsOptions {
	settings: { plugins?: unknown; hooks?: unknown };
	cwd: string;
	sessionId: string;
	sessionPath: string;
	lean: boolean;
	developmentChild: boolean;
	signal: AbortSignal;
	env?: NodeJS.ProcessEnv;
}

/** Load configured plugins (skipped for development children) and build HookManager. */
export async function setupHeadlessHooksAndPlugins(
	opts: SetupHeadlessHooksAndPluginsOptions,
): Promise<HookManager> {
	const hookEnv: Record<string, string> = {
		...((opts.env ?? process.env) as Record<string, string>),
		SVELKA_PROJECT_DIR: opts.cwd,
	};
	if (!opts.developmentChild && !opts.lean) {
		await loadConfiguredPlugins(opts.settings.plugins as never, opts.cwd);
	}
	return new HookManager({
		settings: opts.lean ? {} : normalizeHookSettings(opts.settings.hooks as never),
		cwd: opts.cwd,
		env: hookEnv,
		sessionId: opts.sessionId,
		transcriptPath: opts.sessionPath,
		signal: opts.signal,
		plugins: opts.lean ? undefined : pluginManager,
	});
}

export interface WireHeadlessShadowUniverseOptions {
	settings: Record<string, unknown>;
	provider: LLMProvider;
	model: string;
	maxTokens: number;
	registry: ToolRegistry;
	ctx: ToolContext;
	sessionId: string;
	lean?: boolean;
}

/** Wire Shadow Universe counterfactual explorer + optional auto-capture hooks. */
export async function wireHeadlessShadowUniverse(
	opts: WireHeadlessShadowUniverseOptions,
): Promise<{
	shadowCapture: ((call: ToolCall) => void) | undefined;
	shadowPriors: ((call: ToolCall) => Promise<string>) | undefined;
}> {
	const shadowSettings = opts.settings.shadow as
		| import("../shadow/types.js").ShadowSettings
		| undefined;
	if (opts.lean && shadowSettings?.autoCapture !== true) {
		return { shadowCapture: undefined, shadowPriors: undefined };
	}
	const { createShadowUniverse } = await import("../shadow/engine.js");
	const shadowUniverse = createShadowUniverse(
		{
			provider: opts.provider,
			model: opts.model,
			maxTokens: opts.maxTokens,
			baseRegistry: opts.registry,
			baseCtx: opts.ctx,
		},
		shadowSettings,
		opts.sessionId,
	);
	opts.ctx.shadowUniverse = shadowUniverse ?? undefined;

	let shadowCapture: ((call: ToolCall) => void) | undefined;
	if (shadowUniverse && shadowSettings?.autoCapture) {
		const { createShadowAutoCapture } = await import("../shadow/hook.js");
		const captureFn = createShadowAutoCapture(shadowUniverse);
		shadowCapture = (call) => {
			try {
				captureFn({
					tool_name: call.name,
					tool_input: call.input,
				});
			} catch {
				/* never block */
			}
		};
	}
	const shadowPriors = shadowUniverse
		? (call: ToolCall) => shadowUniverse.getPriorsForCall(call)
		: undefined;
	return { shadowCapture, shadowPriors };
}

export interface WireHeadlessContextToolsOptions {
	ctx: ToolContext;
	commandRegistry: CommandRegistry;
	skillRegistry: Pick<SkillRegistry, "load" | "all">;
	buildCommandContext: () => CommandContext;
}

/** Wire `ctx.runSlashCommand` and `ctx.loadSkill` onto ToolContext. */
export function wireHeadlessContextTools(opts: WireHeadlessContextToolsOptions): void {
	opts.ctx.runSlashCommand = async (name, args) => {
		const raw = `/${name}${args.length ? ` ${args.join(" ")}` : ""}`;
		const disp = await dispatchCommand(
			opts.commandRegistry,
			name,
			args,
			raw,
			opts.buildCommandContext(),
		);
		if (disp.kind === "unknown") {
			return {
				content: disp.suggestion
					? `Unknown command: /${name}. Did you mean /${disp.suggestion}?`
					: `Unknown command: /${name}`,
				isError: true,
			};
		}
		if (disp.kind === "prompt") return { content: disp.prompt };
		if (disp.kind === "jsx") return { content: disp.content };
		return { content: disp.content, isError: disp.isError };
	};

	opts.ctx.loadSkill = async (name, args) => {
		const skill = opts.skillRegistry.load(name);
		if (!skill) {
			const avail =
				opts.skillRegistry
					.all()
					.map((s) => s.name)
					.join(", ") || "none";
			return {
				content: `Skill '${name}' not found. Available skills: ${avail}.`,
				isError: true,
			};
		}
		const header = `# Skill: ${skill.meta.name}\n\n`;
		const argNote = args ? `\n\nArguments: ${args}` : "";
		return { content: `${header}${skill.body}${argNote}` };
	};
}

/** Connect configured MCP servers and wire lazy LSP hooks + exit cleanup. */
export async function startHeadlessMcpAndLsp(opts: {
	ctx: ToolContext;
	registry: ToolRegistry;
	commandRegistry: CommandRegistry;
	developmentChild: boolean;
	lean: boolean;
	isolationHooks?: McpIsolationHooks;
	writeStderr?: (chunk: string) => void;
}): Promise<{ mcp: McpManager; lsp: LspManager }> {
	const writeStderr = opts.writeStderr ?? ((chunk: string) => process.stderr.write(chunk));
	const mcp = new McpManager(
		opts.ctx.cwd,
		opts.isolationHooks ? { isolation: opts.isolationHooks } : undefined,
	);
	if (!opts.developmentChild) {
		await mcp.start((msg) => writeStderr(`${msg}\n`), { forceLazy: true });
	}
	for (const t of mcp.bridgedTools()) opts.registry.register(t);
	for (const cmd of mcp.promptCommands()) {
		if (!opts.commandRegistry.has(cmd.name)) opts.commandRegistry.register(cmd, "mcp");
	}
	wireMcpContext(mcp, opts.registry, opts.ctx, opts.commandRegistry);
	process.once("exit", () => mcp.shutdown());

	const lsp = new LspManager(opts.ctx.cwd);
	if (!opts.developmentChild && !opts.lean) lsp.start((msg) => writeStderr(`${msg}\n`));
	if (lsp.hasServers()) {
		opts.ctx.lspDiagnostics = (p, t) =>
			Promise.race([
				lsp.diagnostics(p, t),
				new Promise<null>((resolve) => {
					const timer = setTimeout(() => resolve(null), 100);
					timer.unref?.();
				}),
			]);
		opts.ctx.lspNavigate = (action, p, line, character, query) =>
			lsp.navigate(action, p, line, character, query);
		process.once("exit", () => lsp.shutdown());
	}
	return { mcp, lsp };
}

/** Configure sandbox confinement and headless permission rules on ToolContext. */
export function wireHeadlessSandboxAndPermissions(opts: {
	ctx: ToolContext;
	settings: Settings;
	permFlags: ReturnType<typeof resolvePermissionFlags>;
	botPolicy: BotPolicy | null;
	writeStderr?: (chunk: string) => void;
}): PermissionConfig {
	const writeStderr = opts.writeStderr ?? ((chunk: string) => process.stderr.write(chunk));
	opts.ctx.sandbox =
		resolveSandbox(
			opts.settings as { sandbox?: SandboxSettings },
			getExecutionGuardProtectedPaths(),
		) ?? undefined;
	if (opts.ctx.sandbox) {
		const reason = opts.ctx.sandbox.unavailableReason();
		writeStderr(
			reason
				? `[sandbox] ${opts.ctx.sandbox.kind} requested but UNAVAILABLE: ${reason} (Bash will refuse)\n`
				: `[sandbox] active: ${opts.ctx.sandbox.kind}\n`,
		);
	}
	const permConfig = resolveHeadlessPermissionConfig(opts.settings, opts.permFlags);
	if (opts.botPolicy) applyBotPolicy(permConfig, opts.botPolicy);
	opts.ctx.permissionRules = {
		allow: permConfig.allow ?? [],
		deny: permConfig.deny ?? [],
	};
	opts.ctx.permissionMode = permConfig.mode;
	return permConfig;
}
