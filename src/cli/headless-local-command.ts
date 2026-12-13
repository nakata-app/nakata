// Fast path for single-shot built-in local slash commands in headless mode
// (e.g. /mcp list --json, /cost, /usage, /swarms, /models, /permissions, /login).
// Skips tool registry, MCP, LSP, system prompt, shadow universe, and directors
// while preserving settings, session, plugins, and SessionStart/SessionEnd hooks.

import {
	type CommandRegistry,
	dispatchCommand,
	parseSlashCommand,
} from "../commands/index.ts";
import { loadSettings } from "../config/settings.ts";
import { normalizeHookSettings } from "../hooks/config.ts";
import { HookManager } from "../hooks/manager.ts";
import { loadConfiguredPlugins } from "../plugins/loader.ts";
import { pluginManager } from "../plugins/plugin.ts";
import { resolveProviderConfig } from "../provider/index.ts";
import { setSessionClosedAt } from "../session/store.ts";
import type { ToolContext } from "../tools/types.ts";
import { loadModelName } from "../tui2/shared/modelPersist.ts";
import type { BotPolicy } from "../bots/scope.ts";
import {
	applyBotPolicy,
	type resolveOutputFormat,
	type resolvePermissionFlags,
} from "./headless-options.ts";
import { resolveHeadlessPermissionConfig } from "./headless-permissions.ts";
import type { SessionStart } from "./headless-session.ts";
import { shouldDeferMcpForLocalCommand } from "./local-command-mcp.ts";

export interface HeadlessLocalCommandInput {
	prompt: string;
	hasStreamInput: boolean;
	commandRegistry: CommandRegistry;
	ctx: ToolContext;
	started: SessionStart;
	ac: AbortController;
	modelOverride: string | null | undefined;
	permFlags: ReturnType<typeof resolvePermissionFlags>;
	botPolicy: BotPolicy | null;
	developmentChild: boolean;
	lean: boolean;
	outputFormat: ReturnType<typeof resolveOutputFormat>;
	writeStdoutAndDrain: (text: string) => Promise<void>;
	writeStderr?: (text: string) => void;
	registerCloseHook?: (fn: () => void) => void;
}

/**
 * Attempt to execute `prompt` on the single-shot local slash-command fast path.
 * Returns `{ handled: true, exitCode }` when a local/jsx command ran (or a
 * SessionStart hook blocked execution), or `{ handled: false }` when the caller
 * should continue full headless initialization.
 */
export async function tryRunHeadlessLocalCommand(
	input: HeadlessLocalCommandInput,
): Promise<{ handled: true; exitCode: number } | { handled: false }> {
	const {
		prompt,
		hasStreamInput,
		commandRegistry,
		ctx,
		started,
		ac,
		modelOverride,
		permFlags,
		botPolicy,
		developmentChild,
		lean,
		outputFormat,
		writeStdoutAndDrain,
	} = input;
	const writeStderr = input.writeStderr ?? ((text: string) => {
		process.stderr.write(text);
	});
	const registerCloseHook = input.registerCloseHook ?? ((fn: () => void) => {
		process.once("exit", fn);
	});

	if (!shouldDeferMcpForLocalCommand(prompt, hasStreamInput, commandRegistry)) {
		return { handled: false };
	}
	const parsed = parseSlashCommand(prompt);
	if (!parsed || !commandRegistry.has(parsed.name)) {
		return { handled: false };
	}

	const providerConfig = resolveProviderConfig(
		modelOverride ?? loadModelName() ?? undefined,
		{ explicit: modelOverride !== undefined },
	);
	const { settings } = loadSettings(ctx.cwd);
	const permConfig = resolveHeadlessPermissionConfig(settings, permFlags);
	if (botPolicy) applyBotPolicy(permConfig, botPolicy);
	const session = started.handle;
	ctx.taskSessionId = session.id;
	if (started.note) writeStderr(`[session] ${started.note}\n`);
	registerCloseHook(() => {
		try {
			setSessionClosedAt(session.id, ctx.cwd, Date.now());
		} catch {
			/* best-effort */
		}
	});

	const hookEnv: Record<string, string> = {
		...(process.env as Record<string, string>),
		SVELKA_PROJECT_DIR: ctx.cwd,
	};
	const enterprisePluginEntries = Array.isArray(settings.plugins)
		? settings.plugins.filter((entry: unknown) => {
			if (entry === "nakata-enterprise-security") return true;
			if (!entry || typeof entry !== "object") return false;
			const item = entry as { id?: unknown; path?: unknown };
			return (
				item.id === "nakata-enterprise-security" ||
				item.path === "nakata-enterprise-security"
			);
		})
		: [];
	if (!developmentChild) await loadConfiguredPlugins(settings.plugins, ctx.cwd);
	else await loadConfiguredPlugins(enterprisePluginEntries, ctx.cwd);

	const hooks = new HookManager({
		settings: lean ? {} : normalizeHookSettings(settings.hooks),
		cwd: ctx.cwd,
		env: hookEnv,
		sessionId: session.id,
		transcriptPath: session.path,
		signal: ac.signal,
		plugins: lean ? undefined : pluginManager,
	});
	if (hooks.hasAnyHooks) {
		const start = await hooks.run("SessionStart", { source: "cli" });
		if (start.blocked || start.stop) {
			const why = start.reason ?? start.stopReason;
			writeStderr(
				`[stopped] SessionStart hook halted the session${why ? `: ${why}` : "."}\n`,
			);
			return { handled: true, exitCode: 2 };
		}
	}

	const disp = await dispatchCommand(
		commandRegistry,
		parsed.name,
		parsed.args,
		parsed.raw,
		{
			cwd: ctx.cwd,
			sessionId: session.id,
			sessionPath: session.path,
			model: providerConfig.model,
			settings,
			permissions: permConfig,
			toolNames: [],
			commands: commandRegistry.infos(),
		},
	);
	if (disp.kind !== "local" && disp.kind !== "jsx") {
		return { handled: false };
	}

	const code = disp.kind === "local" && disp.isError ? 1 : 0;
	if (outputFormat === "json") {
		await writeStdoutAndDrain(
			`${JSON.stringify({
				type: "result",
				subtype: code === 0 ? "success" : "error",
				is_error: code !== 0,
				result: disp.content,
				session_id: session.id,
				stop_reason: "command",
				usage: null,
			})}\n`,
		);
	} else {
		const text = disp.content.endsWith("\n")
			? disp.content
			: `${disp.content}\n`;
		await writeStdoutAndDrain(text);
	}
	if (hooks.hasAnyHooks) {
		try {
			await hooks.run("SessionEnd", { reason: "command" });
		} catch {
			/* best-effort cleanup */
		}
	}
	return { handled: true, exitCode: code };
}
