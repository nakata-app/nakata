#!/usr/bin/env bun
// Svelka headless (-p / --print) entrypoint.
// One engine, one registry. The provider may be a fallback chain
// (one primary + SVELKA_FALLBACK_MODELS), still a single LLMProvider to the engine.
//
// Usage:
//   bun run src/cli/headless.ts -p "your prompt here"
//   echo "your prompt" | bun run src/cli/headless.ts
//
// Env vars that control behaviour:
//   SVELKA_MODEL         , model id (default: deepseek-v4-pro)
//   SVELKA_MAX_TOKENS    , max tokens per provider call (default: 8192)
//   SVELKA_TEMPERATURE   , temperature (default: provider default)
//   SVELKA_PROVIDER_KEY  , override API key regardless of provider
//   DEEPSEEK_API_KEY     , API key when using deepseek-* models
//   OPENAI_API_KEY       , API key when using gpt-* / o1 / o3 models
//   DEEPSEEK_BASE_URL    , override DeepSeek base URL
//   OPENAI_BASE_URL      , override OpenAI base URL
//   CUSTOM_LLM_BASE_URL  , base URL for custom / minimax providers
//
// The real system prompt is assembled from reference/svelka-prompts.ts via
// getSystemPrompt() and joined with "\n\n". NOTE: this reproduces the RAW
// getSystemPrompt() output; a runtime "# Git" section is intentionally omitted for now.

import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CommandContext } from "../commands/index.ts";
import type { BgExitInfo } from "../tools/bg-process.ts";
import type { ToolContext } from "../tools/types.ts";
import { warnUnknownFlags } from "./headless-flags.ts";
import { CLI_HELP_TEXT } from "./help.ts";

// ── ToolContext ──────────────────────────────────────────────────────────────

function buildContext(signal?: AbortSignal): ToolContext {
	return {
		cwd: process.cwd(),
		// Expose a minimal, safe env slice; never forward all of process.env.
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

// ── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
	// `--compile-instructions` is a convenience alias for the opt-in env flag so
	// power users can enable the Instruction Compiler without exporting env.
	// `--explain-instruction` is a developer flag: it turns the compiler on AND
	// dumps the full interpretation for diagnosis (no user-facing slash command).
	if (process.argv.includes("--compile-instructions")) process.env.SVELKA_COMPILE_INSTRUCTIONS = "1";
	if (process.argv.includes("--explain-instruction")) {
		process.env.SVELKA_COMPILE_INSTRUCTIONS = "1";
		process.env.SVELKA_EXPLAIN_INSTRUCTION = "1";
	}
	warnUnknownFlags();
	// Fast path for --help / -h and --version / -v before loading startup modules.
	const fastArgs = process.argv.slice(2);
	if (fastArgs.includes("--help") || fastArgs.includes("-h")) {
		process.stdout.write(CLI_HELP_TEXT);
		process.exit(0);
	}
	if (fastArgs.includes("--version") || fastArgs.includes("-v")) {
		let version = "unknown";
		try {
			const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
				version?: string;
			};
			if (pkg.version) version = pkg.version;
		} catch {
			// Bundled binary without a co-located package.json: fall back to "unknown".
		}
		process.stdout.write(`nakata ${version}\n`);
		process.exit(0);
	}

	const [
		{ killLingeringShellGroups },
		{ killAllBackground, setBackgroundExitListener },
		{ createApprovalAsker },
		{ notifyApprovalPending },
		{
			maybeHandleStopAutoResume,
			maybeRunBestOfNAndExit,
			parseAndValidateHeadlessFlags,
			resolvePrompt,
			runWatchdogStartupGuards,
			writeStdoutAndDrain,
		},
		{ tryRunHeadlessLocalCommand },
		{ resolveSessionStart },
		{ isDevelopmentChild },
		{ resolveSessionIsolationHooks },
		{ isEnvTruthy },
		{ createProviderChain, resolveProviderConfig, runtimeEffort },
		{ loadModelName },
		{ createUndoLog },
		{ createAuditLog },
		{ createToolOutputWriter },
		{ createStdinAsker },
		{ createStreamInput },
		{ loadSettings, persistUserAllowRule },
		{ readSessionWindow, setSessionClosedAt },
		{ activateProfileFromArgv, runtimeHome },
		{ buildCommandRegistry, registerUserCommands, parseSlashCommand, dispatchCommand },
		{ remainingAutoResumeTurns },
		{ permissionQuestion },
		{ markCheckpoint, readCheckpoint },
		{ bindAutoResumeCancellation, deleteAutoResume },
	] = await Promise.all([
		import("../tools/bash.ts"),
		import("../tools/bg-process.ts"),
		import("../bots/approvals.ts"),
		import("../bots/notify.ts"),
		import("./headless-bootstrap.ts"),
		import("./headless-local-command.ts"),
		import("./headless-session.ts"),
		import("../tools/development-boundary.ts"),
		import("../safety/isolation-policy-loader.ts"),
		import("../utils/env.ts"),
		import("../provider/index.ts"),
		import("../tui2/shared/modelPersist.ts"),
		import("../tools/undo-log.ts"),
		import("../tools/audit-log.ts"),
		import("./stream-json.ts"),
		import("./stream-ask.ts"),
		import("./stream-input.ts"),
		import("../config/settings.ts"),
		import("../session/store.ts"),
		import("../profile/runtime.ts"),
		import("../commands/index.ts"),
		import("../orchestration/auto-resume.ts"),
		import("./permission-question.ts"),
		import("../orchestration/checkpoint.ts"),
		import("../orchestration/auto-resume-scheduler.ts"),
	]);

	const activeProfile = activateProfileFromArgv();
	if (activeProfile) {
		process.stderr.write(
			`[profile] ${activeProfile.name} · ${activeProfile.workspace}\n`,
		);
	}
	runWatchdogStartupGuards();
	maybeHandleStopAutoResume();
	const {
		jsonSchema,
		outputFormat,
		askViaStdin,
		inputFormat,
		maxTurnsOverride,
		maxMsOverride,
		appendSystemPrompt,
		modelOverride,
		permFlags,
		botPolicy,
		autoResumeEnabled,
		bestOfN,
		superAgentEnabled,
	} = parseAndValidateHeadlessFlags();

	const streamInput = inputFormat === "stream-json"
		? createStreamInput({ input: process.stdin, write: (line) => process.stdout.write(`${line}\n`) })
		: null;
	let prompt = streamInput ? await streamInput.nextMessage() : resolvePrompt();
	if (prompt === null) process.exit(0);
	let streamTurn = 0;

	await maybeRunBestOfNAndExit({
		bestOfN,
		autoResumeEnabled,
		outputFormat,
		prompt,
	});

	// Cooperative cancellation: honour Ctrl-C + SIGTERM cleanly.
	const ac = new AbortController();
	process.once("SIGINT", () => {
		process.stderr.write("\n[interrupted]\n");
		killAllBackground();
		killLingeringShellGroups();
		ac.abort();
	});
	process.once("SIGTERM", () => {
		process.stderr.write("\n[terminated]\n");
		// A stopped run takes its background jobs with it (they live in their
		// own process groups, so the host's kill never reaches them).
		killAllBackground();
		killLingeringShellGroups();
		ac.abort();
	});


	const ctx = buildContext(ac.signal);
	if (streamInput) ctx.hostRequest = streamInput.hostRequest;
	if (askViaStdin) {
		ctx.askUser = streamInput ? streamInput.askUser : createStdinAsker({
			write: (line) => process.stdout.write(`${line}\n`),
			input: process.stdin,
			signal: ac.signal,
		});
	}
	// A host that answers questions can answer permission prompts too. Without
	// this every "ask" decision was auto-denied in the desktop's Review mode.
	// NOTE: standalone declaration (not an inline ternary arrow) — older Babel
	// TS parsing used by refactor-integrity rejects a return-type-annotated
	// async arrow in ternary expression position.
	const askViaHost = async (call: { name: string; input: unknown }, why?: string): Promise<"allow" | "deny"> => {
		const always = call.name === "Bash" ? [] : [{ label: "Always allow", description: `Saves ${call.name} to your allow list.` }];
		let answers: string[];
		try {
			answers = await ctx.askUser!({
				header: "Permission",
				question: permissionQuestion(call.name, call.input, why),
				options: [{ label: "Allow once", description: "Run this call only." }, ...always, { label: "Deny", description: "Block this call." }],
			});
		} catch {
			return "deny";
		}
		const choice = answers[0];
		if (choice === "Always allow") persistUserAllowRule(call.name, ctx.cwd);
		return choice === "Allow once" || choice === "Always allow" ? "allow" : "deny";
	};
	// A bot run has no one at the keyboard: its asks wait in the approval queue.
	const askPermission = botPolicy
		? createApprovalAsker({
			dir: botPolicy.approvalDir,
			bot: botPolicy.bot,
			runId: botPolicy.runId,
			timeoutMs: botPolicy.approvalTimeoutMs,
			signal: ac.signal,
			onPending: (approval) => void notifyApprovalPending(approval),
		})
		: ctx.askUser ? askViaHost : undefined;
	// Resolve session continuation (--continue / --resume) BEFORE starting MCP, so
	// a bad session id exits without leaking spawned servers.
	const started = resolveSessionStart(ctx.cwd);
	if (autoResumeEnabled) bindAutoResumeCancellation(ac.signal, ctx.cwd, started.handle.id);
	let runMaxTurns = maxTurnsOverride;
	if (autoResumeEnabled) {
		try {
			const checkpoint = readCheckpoint(ctx.cwd, started.handle.id);
			runMaxTurns = remainingAutoResumeTurns(checkpoint ? checkpoint.totalTurns : 0, maxTurnsOverride);
			if (runMaxTurns === 0) throw new Error("auto-resume total turn budget exhausted");
		} catch (error) {
			deleteAutoResume(started.handle.id);
			const reason = error instanceof Error ? error.message : String(error);
			markCheckpoint(ctx.cwd, started.handle.id, "aborted", { reason });
			process.stderr.write(`[auto-resume] ${reason}\n`);
			process.exit(1);
		}
	}
	// Lean: core tool surface only. Cuts ~10k tool-schema tokens/turn.
	// Opt-in via --lean or SVELKA_LEAN=1 (headless micro-fixes, CI, dogfood).
	const developmentChild = isDevelopmentChild();
	const lean =
		developmentChild ||
		process.argv.slice(2).includes("--lean") ||
		isEnvTruthy(process.env.SVELKA_LEAN);
	// getSystemPrompt / memdir read SVELKA_LEAN from env; mirror --lean into env.
	if (lean) process.env.SVELKA_LEAN = "1";
	// Lean mode optimizes headless micro-tasks for latency and skips reading/writing
	// the full evolution log unless explicitly opted back in via SVELKA_EVOLUTION.
	const explicitEvolution = process.env.SVELKA_EVOLUTION?.trim().toLowerCase();
	const leanEvolutionOff =
		lean &&
		explicitEvolution !== "on" &&
		explicitEvolution !== "1" &&
		explicitEvolution !== "true";
	if (leanEvolutionOff && process.env.SVELKA_EVOLUTION === undefined) {
		process.env.SVELKA_EVOLUTION = "off";
	}
	// Lean single-shot runs skip workspace .svelka/{undo,audit} directory creation so
	// clean git working trees never gain untracked `.svelka/` entries or extra fsyncs.
	if (!lean) {
		// Wire the filesystem undo log so Write/Edit/MultiEdit record mutations and
		// /undo can roll them back. Per-session + per-cwd (stored under .svelka/undo/).
		ctx.undoLog = createUndoLog(ctx.cwd, started.handle.id);
		// Wire the audit trail so every tool call is recorded (redacted) to disk.
		ctx.auditLog = createAuditLog(ctx.cwd, started.handle.id);
	}
	const commandRegistry = buildCommandRegistry();
	// User-defined slash commands from .nakata/commands/*.md.
	// Built-ins win on a name collision (a stray file can't shadow /help).
	{
		const uc = registerUserCommands(commandRegistry, ctx.cwd);
		if (uc.added.length > 0) {
			process.stderr.write(
				`[cmd] loaded ${uc.added.length} user command(s): ${uc.added.map((n) => `/${n}`).join(" ")}\n`,
			);
		}
		for (const name of uc.skipped) {
			process.stderr.write(
				`[cmd] skipped user command '/${name}': name is built-in\n`,
			);
		}
	}

	const localOutcome = await tryRunHeadlessLocalCommand({
		prompt,
		hasStreamInput: streamInput !== null,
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
	});
	if (localOutcome.handled) {
		process.exit(localOutcome.exitCode);
	}

	// Defer heavy agent/tool/orchestration/prompt/MCP/LSP runtimes until after
	// single-shot local slash commands exit above, loading them in parallel so
	// full headless turns pay no serial import tax.
	const [
		{ finishAutoResume },
		{ compactAndPersist, runQuery },
		{
			checkUncensoredSafetyGate,
			runHeadlessInstructionCompiler,
		},
		{
			emitHeadlessFinalOutput,
			runHeadlessPostRunVerification,
		},
		{
			buildHeadlessToolSurface,
			setupHeadlessHooksAndPlugins,
			startHeadlessMcpAndLsp,
			wireHeadlessContextTools,
			wireHeadlessSandboxAndPermissions,
			wireHeadlessShadowUniverse,
		},
		{ runHeadlessTracedStream },
		{ makeExecuteTool },
		{ mandatoryDispatchNudge },
		{ runSuperAgentQuery },
		{ frameHookContext },
		{ tieredToolsNotice },
		{ buildUserMessage, expandAtMentions },
		{ getSystemPrompt },
		{ appendSharedPromptSections },
		{ ensureMnemonicsDaemon },
		{ createAdvisorRuntime },
		{ readManualVerdictFromEnv },
		{ loadUsage },
		{ makeAgentRunner },
		{ agentRegistry },
		{ wireDirectors },
		{ buildSkillRegistry },
		{ deferredMcpPromptSection },
	] = await Promise.all([
		import("./headless-auto-resume.ts"),
		import("../agent/query.ts"),
		import("./headless-preflight.ts"),
		import("./headless-post-run.ts"),
		import("./headless-runtime-setup.ts"),
		import("./headless-turn-runner.ts"),
		import("../tools/registry.ts"),
		import("../director/mandatory-dispatch.ts"),
		import("../orchestration/super-agent-query.ts"),
		import("../hooks/context.ts"),
		import("./registry-setup.ts"),
		import("./at-mention.ts"),
		import("../prompts/system.ts"),
		import("../prompts/shared-sections.ts"),
		import("../memory/mnemonics-daemon.ts"),
		import("../advisor/runtime.ts"),
		import("../advisor/manual-source.ts"),
		import("../session/usage.ts"),
		import("../agent/subagent.ts"),
		import("../agents/registry.ts"),
		import("../director/wire.ts"),
		import("../skills/index.ts"),
		import("../mcp/wire.ts"),
	]);

	if (!lean) {
		void ensureMnemonicsDaemon({
			signal: ac.signal,
			log: (line) => process.stderr.write(`${line}\n`),
		}).catch(() => {
			/* best-effort memory startup must never block headless execution */
		});
	}
	const { registry, tiered, unusableTools } = buildHeadlessToolSurface({
		lean,
		developmentChild,
		permFlags,
		ctx,
	});
	// Discover skills (built-in + ~/.svelka/skills + <cwd>/.svelka/skills). In lean
	// mode the skill catalog is omitted from prompts, so build lazily only if invoked.
	let loadedSkillRegistry: ReturnType<typeof buildSkillRegistry> | undefined;
	const getSkillRegistry = () => (loadedSkillRegistry ??= buildSkillRegistry(ctx.cwd));
	const skillRegistry = lean
		? {
				load: (name: string) => getSkillRegistry().load(name),
				all: () => getSkillRegistry().all(),
			}
		: getSkillRegistry();
	const discoveredSkills = lean ? [] : skillRegistry.all();

	// --model <id> override (parsed up top): pass it THROUGH resolveProviderConfig
	// so it re-derives type/baseUrl/apiKey for that model's provider, spreading +
	// replacing only .model would send a cross-provider model (e.g. gpt-4o) to the
	// DeepSeek endpoint with the DeepSeek key.
	// Sticky model also applies headless: ~/.svelka/model holds the last model
	// the user picked in the TUI (/model). Precedence stays CLI --model > env
	// SVELKA_MODEL > persisted file > provider default, mirroring the TUI startup.
	const providerConfig = resolveProviderConfig(
		modelOverride ?? loadModelName() ?? undefined,
		{ explicit: modelOverride !== undefined },
	);
	const provider = createProviderChain(providerConfig);

	const isolationHooks = resolveSessionIsolationHooks({
		cwd: ctx.cwd,
		home: runtimeHome(),
		builtins: registry.all().map((t) => t.name),
	});

	const { mcp } = await startHeadlessMcpAndLsp({
		ctx,
		registry,
		commandRegistry,
		developmentChild,
		lean,
		isolationHooks,
	});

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
		{ nonInteractive: true, visibleToolNames },
	);
	const envSectionIdx = promptSections.findIndex((s) =>
		s.startsWith("# Environment"),
	);
	const envSection =
		envSectionIdx >= 0 ? promptSections.splice(envSectionIdx, 1)[0] : null;
	let systemPrompt = promptSections.join("\n\n");

	// Entrypoint-shared tail (skills + MCP instructions + runtime guidance) lives
	// in ONE helper so the TUI and headless can never drift apart again.
	// Lean skips instruction blobs and skill catalogs so the static prefix stays compact.
	const activeSkills =
		lean || unusableTools.has("Skill")
			? []
			: skillRegistry.all().filter((s) => s.source !== "user");
	systemPrompt = await appendSharedPromptSections(
		systemPrompt,
		activeSkills,
		[],
		ctx.cwd,
	);
	systemPrompt += deferredMcpPromptSection(mcp);

	// In lean mode # Tool inventory is omitted, so keep the compact tiered notice.
	if (tiered && lean && registry.toDefinitions().length > visibleToolNames.size) {
		systemPrompt += `\n\n${tieredToolsNotice(visibleToolNames.size, registry.toDefinitions().length)}`;
	}

	// Dynamic environment (CWD, git status, model ID) is passed via QueryOptions.environmentSection
	// into the user-turn [dynamic task context] rather than messages[0] (system), keeping
	// tools + system 100% static across workspaces for cross-run KV prefix caching.

	// --append-system-prompt: extra per-run instructions appended last (highest
	// salience) so a script can steer behaviour without editing any file.
	if (appendSystemPrompt) {
		systemPrompt += `\n\n${appendSystemPrompt}`;
	}

	// --json-schema: constrain the final output. Appended last (highest salience)
	// so it overrides any looser output guidance. The model self-validates with
	// the StructuredOutput tool; its FINAL message must be the bare JSON value so
	// the json result object's .result is directly parseable.
	if (jsonSchema) {
		systemPrompt +=
			`\n\nOUTPUT CONTRACT: your final answer MUST be a single JSON value that ` +
			`conforms exactly to this JSON Schema:\n${JSON.stringify(jsonSchema)}\n` +
			`Before finishing, call the StructuredOutput tool with that value as \`data\` ` +
			`and the schema above as \`schema\` to confirm it validates. Your final ` +
			`message must contain ONLY the JSON value: no prose, no explanation, and no ` +
			`markdown code fences.`;
	}

	const { settings } = loadSettings(ctx.cwd);
	const permConfig = wireHeadlessSandboxAndPermissions({
		ctx,
		settings,
		permFlags,
		botPolicy,
	});

	// Record this run in a JSONL session (~/.svelka/projects/<cwd>/<id>.jsonl).
	// The handle is new, or a continued/resumed one (resolved above).
	const session = started.handle;
	ctx.taskSessionId = session.id;
	if (started.note) process.stderr.write(`[session] ${started.note}\n`);
	// Record the session close time so /sessions can rank recently closed
	// sessions at the top by true close order, not last-message mtime.
	process.once("exit", () => {
		try {
			setSessionClosedAt(session.id, ctx.cwd, Date.now());
		} catch {
			/* best-effort */
		}
	});

	const hooks = await setupHeadlessHooksAndPlugins({
		settings,
		cwd: ctx.cwd,
		sessionId: session.id,
		sessionPath: session.path,
		lean,
		developmentChild,
		signal: ac.signal,
	});

	if (!lean) {
		// Load persistent agent definitions from .svelka/agents/*.md
		agentRegistry.load(ctx.cwd);

		// Wire the sub-agent spawner onto the context so the Agent tool can run
		// nested agents (each sub-agent is its own runQuery, with a
		// tool set that excludes Agent, no recursive spawning). The same hook
		// manager is threaded in so a sub-agent fires SubagentStop when it finishes.
		const agentRunner = makeAgentRunner({
			provider,
			model: providerConfig.model,
			maxTokens: providerConfig.maxTokens ?? 8192,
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
		});
		ctx.spawnAgent = agentRunner.spawn;
		ctx.swarmSessionId = session.id;
		ctx.continueAgent = agentRunner.continueAgent;
		ctx.readAgentOutput = agentRunner.readAgentOutput;

		// Director dispatchers (Zeus, background Zeus, Nest, Fleet, Workflow).
		wireDirectors({
			ctx, provider, model: providerConfig.model, maxTokens: providerConfig.maxTokens ?? 8192,
			registry, permission: { config: permConfig, ctx: { cwd: ctx.cwd } }, hooks, signal: ac.signal,
			delegationIsolation: isolationHooks,
		});
	} else {
		// Still keep exact sub-agent ctx.cwd contract visible even when lean skips eager wiring.
		ctx.swarmSessionId = session.id;
	}

	const { shadowCapture, shadowPriors } = await wireHeadlessShadowUniverse({
		settings: settings as Record<string, unknown>,
		provider,
		model: providerConfig.model,
		maxTokens: providerConfig.maxTokens ?? 8192,
		registry,
		ctx,
		sessionId: session.id,
		lean,
	});

	// A read-only snapshot of session state for slash commands.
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

	wireHeadlessContextTools({
		ctx,
		commandRegistry,
		skillRegistry,
		buildCommandContext,
	});

	// MCP resource accessors are wired via wireMcpContext (above) so deferred
	// servers can still surface a "call EnableMcp" message instead of silence.

	// SessionStart hook: may inject additional system context, or halt the run
	// outright (block / continue:false).
	if (hooks.hasAnyHooks) {
		const start = await hooks.run("SessionStart", { source: "cli" });
		if (start.blocked || start.stop) {
			const why = start.reason ?? start.stopReason;
			process.stderr.write(
				`[stopped] SessionStart hook halted the session${why ? `: ${why}` : "."}\n`,
			);
			process.exit(2);
		}
		if (start.additionalContext) {
			systemPrompt = `${systemPrompt}\n\n${start.additionalContext}`;
		}
	}

	const finishStream = async (code: number): Promise<never> => {
		if (hooks.hasAnyHooks) {
			try { await hooks.run("SessionEnd", { reason: code === 0 ? "done" : "error" }); }
			catch { /* best-effort cleanup */ }
		}
		process.exit(code);
	};

	while (true) {
	// Slash-command interception: a "/..." prompt is a command, not a model
	// prompt. Local/jsx commands run here and exit; a prompt command expands into
	// the model prompt. An unknown "/foo" falls through to the model unchanged.
	let effectivePrompt = prompt;
	{
		const parsed = parseSlashCommand(prompt);
		if (parsed && commandRegistry.has(parsed.name)) {
			const disp = await dispatchCommand(
				commandRegistry,
				parsed.name,
				parsed.args,
				parsed.raw,
				buildCommandContext(),
			);
			if (disp.kind === "local" || disp.kind === "jsx") {
				const code = disp.kind === "local" && disp.isError ? 1 : 0;
				if (outputFormat === "json" || streamInput) {
					// A command result must also be ONE parseable object in json mode.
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
						: disp.content + "\n";
					await writeStdoutAndDrain(text);
				}
				if (streamInput) {
					const nextPrompt = await streamInput.nextMessage();
					if (nextPrompt === null) return await finishStream(code);
					// The host may still hold this message in its own queue: say it was
					// taken in, so it is not sent again as a new run.
					process.stdout.write(`${JSON.stringify({ type: "steered", content: nextPrompt })}\n`);
					prompt = nextPrompt;
					streamTurn++;
					continue;
				}
				if (hooks.hasAnyHooks) {
					try {
						await hooks.run("SessionEnd", { reason: "command" });
					} catch {
						/* best-effort cleanup */
					}
				}
				process.exit(code);
			}
			if (disp.kind === "prompt") {
				effectivePrompt = disp.additionalContext
					? `${disp.prompt}\n\n${disp.additionalContext}`
					: disp.prompt;
			}
		}
	}

	// @-file mention expansion: attach the contents of any
	// @path the user referenced so the model sees them without a separate Read.
	// CLI boundary only, runs before the hook and the engine. Image @-mentions are
	// carried as inline images on the user turn (vision), mirroring the TUI; a
	// text-only path keeps the message text-only.
	const at = expandAtMentions(effectivePrompt, ctx.cwd);
	if (at.attached.length > 0) {
		effectivePrompt = at.text;
		process.stderr.write(
			`[@] attached ${at.attached.length} file(s): ${at.attached.join(", ")}\n`,
		);
	}
	if (at.images.length > 0) {
		process.stderr.write(
			`[@] attached ${at.images.length} image(s): ${at.images.map((i) => i.name).join(", ")}\n`,
		);
	}

	// Uncensored models: 18+ consent first, then the hard floor before the
	// model ever sees the message. A blocked turn answers with the reason and,
	// in a stream session, waits for the next message instead of exiting.
	{
		const { refusal } = await checkUncensoredSafetyGate({
			model: providerConfig.model,
			prompt: effectivePrompt,
			signal: ac.signal,
		});
		if (refusal) {
			if (outputFormat === "json" || streamInput) {
				await writeStdoutAndDrain(
					`${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: refusal, session_id: session.id, stop_reason: "safety", usage: null })}\n`,
				);
			} else {
				await writeStdoutAndDrain(`${refusal}\n`);
			}
			if (streamInput) {
				const nextPrompt = await streamInput.nextMessage();
				if (nextPrompt === null) return await finishStream(0);
				process.stdout.write(`${JSON.stringify({ type: "steered", content: nextPrompt })}\n`);
				prompt = nextPrompt;
				streamTurn++;
				continue;
			}
			process.exit(0);
		}
	}

	// UserPromptSubmit hook: may block/halt the (possibly expanded) prompt or
	// inject context.
	if (hooks.hasAnyHooks) {
		const submit = await hooks.run("UserPromptSubmit", {
			prompt: effectivePrompt,
		});
		if (submit.blocked || submit.stop) {
			const why = submit.reason ?? submit.stopReason;
			process.stderr.write(
				`[${submit.stop && !submit.blocked ? "stopped" : "blocked"}] ` +
					`UserPromptSubmit hook rejected the prompt${why ? `: ${why}` : "."}\n`,
			);
			process.exit(2);
		}
		if (submit.additionalContext) {
			effectivePrompt = `${effectivePrompt}\n\n${frameHookContext(submit.additionalContext)}`;
		}
	}

	const compiledPreflight = await runHeadlessInstructionCompiler({
		cwd: ctx.cwd,
		sessionId: session.id,
		prompt: effectivePrompt,
		provider,
		model: providerConfig.model,
		signal: ac.signal,
		...(leanEvolutionOff ? { warmEpisodes: () => {} } : {}),
	});
	effectivePrompt = compiledPreflight.effectivePrompt;
	const authorizesWork = compiledPreflight.authorizesWork;
	const turnAuthority = compiledPreflight.turnAuthority;

	// A --continue/--resume session's on-disk history must be compacted+rewritten when
	// it grows large, else the JSONL grows unbounded and every reload reads the full
	// file (runQuery's compaction is in-memory only). Mirror the TUI (Fire-36).
	// Graceful: on a failed summary call the full history is kept untouched.
	// When the in-memory view was capped (started.priorCapped), we must NOT
	// rewrite the disk with the truncated view — that would permanently drop the
	// earlier history. The bounded read already keeps RAM flat, so we skip the
	// persist pass and let runQuery's in-memory compaction bound the context.
	const tailWindow = streamTurn === 0
		? null
		: readSessionWindow(session.id, ctx.cwd, runtimeHome(), 1200);
	const priorBase = streamTurn === 0 ? started.prior : tailWindow!.messages;
	const priorCapped = streamTurn === 0 ? started.priorCapped : tailWindow!.truncated;
	const { messages: priorMessages, compacted: priorCompacted } = priorCapped
		? { messages: priorBase, compacted: false }
		: await compactAndPersist(
				priorBase,
				provider,
				providerConfig.model,
				session,
				{ signal: ac.signal, cwd: ctx.cwd },
			);

	// runQuery wraps the ONE engine (runAgent): retry decorator + permission
	// gating + session persistence + optional compaction.
	// Per-request effort: read the env so /effort commands take effect immediately
	// without requiring a provider rebuild (unlike the provider's baked-in configEffort).
	// RememberPreference needs the session id (two-session promotion); its
	// notice goes to stderr like the marker-based observer path below.
	ctx.corrections = {
		sessionId: session.id,
		userMessage: prompt,
		onNotice: (message) => process.stderr.write(`${message}\n`),
	};
	// Complex prompts get a first-move steering nudge toward the right
	// orchestrator (Fleet/Zeus/Nest/Workflow) instead of a blind pre-Fleet round.
	// The model still chooses the tool and the goal; this only makes dispatch the
	// obvious first move so complex work is not ground out inline as one long,
	// drifting tool-call chain. Pure + synchronous: no double work, never throws.
	const hasOrchestrators = Boolean(
		registry.get("SwarmStart") || registry.get("Fleet") || registry.get("Workflow"),
	);
	const dispatchHint =
		superAgentEnabled || !authorizesWork || lean || !hasOrchestrators
			? null
			: mandatoryDispatchNudge(effectivePrompt);
	if (dispatchHint) effectivePrompt += `\n\n${dispatchHint}`;

	// Advisor Bridge runtime activation (opt-in via settings.advisor.enabled).
	// Headless is non-interactive: the manual provider reads a verdict from an
	// env/file source. Without a source the factory returns null (advisor stays
	// off) so a headless run can NEVER deadlock waiting for a human verdict.
	const advisorRuntime = createAdvisorRuntime(settings, {
		cwd: ctx.cwd,
		taskId: session.id,
		goal: effectivePrompt.slice(0, 200),
		onStatus: (line) => process.stderr.write(`[advisor] ${line}\n`),
		onDiagnostic: (line) => process.stderr.write(`[advisor] ${line}\n`),
		signal: ac.signal,
		manualVerdictSource: readManualVerdictFromEnv(),
	});

	const trackedBackgroundTasks = new Set<Promise<unknown>>();
	const trackBackgroundTask = (task: Promise<unknown>): void => {
		trackedBackgroundTasks.add(task);
		void task.then(
			() => trackedBackgroundTasks.delete(task),
			() => trackedBackgroundTasks.delete(task),
		);
	};

	// stream-json consumers (the desktop) see a running Bash's output live
	// instead of a silent spinner until the sealed tool_result.
	const toolOutputWriter =
		outputFormat === "stream-json"
			? createToolOutputWriter((line) => process.stdout.write(`${line}\n`))
			: null;
	// Bound in-flight tools (especially Bash) to --max-time / SVELKA_MAX_TIME
	// without aborting `ac` (which represents caller/SIGINT cancellation).
	const baseCtxSignal = ctx.signal;
	const toolDeadlineAc = maxMsOverride !== undefined && maxMsOverride > 0 ? new AbortController() : null;
	const toolDeadlineTimer = toolDeadlineAc && maxMsOverride !== undefined
		? setTimeout(() => toolDeadlineAc.abort(), Math.min(maxMsOverride, 2_147_483_647))
		: null;
	if (toolDeadlineAc) {
		ctx.signal = baseCtxSignal
			? AbortSignal.any([baseCtxSignal, toolDeadlineAc.signal])
			: toolDeadlineAc.signal;
	}
	const pendingBgSystem: string[] = [];
	setBackgroundExitListener((info: BgExitInfo) => {
		const status = info.exitCode === 0 ? "completed successfully" : info.exitCode !== null ? `exited with code ${info.exitCode}` : info.exitSignal ? `killed by ${info.exitSignal}` : "ended";
		const duration = Math.round(info.durationMs / 1000);
		const outText = info.stdout ? info.stdout.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").trim() : "";
		const errText = info.stderr ? info.stderr.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").trim() : "";
		const body = [outText ? `stdout:\n${outText}` : "", errText ? `stderr:\n${errText}` : ""].filter(Boolean).join("\n\n") || "(no output)";
		pendingBgSystem.push(`<system-reminder>Background process ${info.id}${info.label ? ` (${info.label})` : ""} ${status} after ${duration}s. Command: ${info.command.slice(0, 200)}.\n${body}</system-reminder>`);
	});
	streamInput?.setRunning(true);
	const events = superAgentEnabled
		? runSuperAgentQuery({
				context: {
					provider,
					baseRegistry: registry,
					baseCtx: ctx,
					permission: { config: permConfig, ctx: { cwd: ctx.cwd } },
					onAsk: askPermission,
					hooks,
					cwd: ctx.cwd,
					home: runtimeHome(),
					routerModel: process.env.NAKATA_ROUTER_MODEL,
					workerModel: process.env.NAKATA_WORKER_MODEL,
				},
				session,
				prompt: effectivePrompt,
				priorMessages,
				config: { worker: { maxTokens: providerConfig.maxTokens ?? 8192 } },
			})
		: runQuery({
			provider,
			model: providerConfig.model,
		autoRoute: process.env.NAKATA_ADAPTIVE_ROUTER === "1",
		modelPinned: Boolean(modelOverride || process.env.SVELKA_MODEL || loadModelName()),
		systemPrompt,
		environmentSection: envSection ?? undefined,
		silentToolThreshold: outputFormat === "json" ? 0 : undefined,
		maxTokens: providerConfig.maxTokens ?? 8192,
		reasoningEffort: runtimeEffort() ?? providerConfig.reasoningEffort,
		maxTurns: runMaxTurns,
		maxMs: maxMsOverride,
		// Getter: EnableMcp mid-run registers tools; next provider turn must see them.
		// Tiered mode narrows this to the visible set (== full list when off).
		tools: () => registry.toVisibleDefinitions(),
		executeTool: makeExecuteTool(
			registry,
			ctx,
			toolOutputWriter ? (call, chunk) => toolOutputWriter.push(call.id, chunk) : undefined,
			isolationHooks,
		),
		toolIsConcurrencySafe: (name) =>
			registry.get(name)?.concurrencySafe ?? false,
		messages: [...priorMessages, buildUserMessage(effectivePrompt, at.images)],
		permission: {
			config: permConfig,
			ctx: { cwd: ctx.cwd },
			toolIsReadOnly: (name) => registry.get(name)?.readOnly ?? false,
			onAsk: askPermission,
		},
		session: { handle: session, cwd: ctx.cwd },
		corrections: {
			userMessage: prompt,
			onNotice: (message) => process.stderr.write(`${message}\n`),
		},
		hooks,
		retry: { maxRetries: 3 },
		turnAuthority,
		// Already compacted+persisted above → skip the initial pre-query pass;
		// intraRun stays enabled so long multi-turn runs summarize mid-run when context grows.
		compact: {
			enabled: !priorCompacted,
			intraRun: true,
			priorCapped,
			knownContextTokens: loadUsage(ctx.cwd, session.id).context || undefined,
		},
		signal: ac.signal,
		shadowCapture,
		shadowPriors,
		trackBackgroundTask,
		drainPendingSystemMessages: () => pendingBgSystem.splice(0),
		...(streamInput ? { drainPendingUserMessages: streamInput.drainPendingUserMessages, steering: streamInput.steering } : {}),
		...(advisorRuntime ? { advisor: advisorRuntime.queryOption } : {}),
		...(leanEvolutionOff ? { evolution: { enabled: false } } : {}),
	});

	const tracedRun = await runHeadlessTracedStream({
		events,
		outputFormat,
		toolOutputWriter,
		sessionId: session.id,
		sessionPath: session.path,
		jsonSchema,
		providerType: providerConfig.type,
		model: providerConfig.model,
		ctx,
		baseCtxSignal,
		toolDeadlineTimer,
		streamInput,
		trackedBackgroundTasks,
		hooks,
	});
	let exitCode = tracedRun.exitCode;
	const { streamResult, currentRunTurns } = tracedRun;

	const postRun = await runHeadlessPostRunVerification({
		sessionId: session.id,
		cwd: ctx.cwd,
		exitCode,
		model: providerConfig.model,
		provider,
	});
	exitCode = postRun.exitCode;
	emitHeadlessFinalOutput({
		outputFormat,
		sessionId: session.id,
		model: providerConfig.model,
		exitCode,
		streamResult,
		finalVerification: postRun.finalVerification,
		runMaxTurns,
		maxMsOverride,
		interrupted: ac.signal.aborted,
	});
	if (autoResumeEnabled) {
		exitCode = await finishAutoResume({
			ctx, ac, session, exitCode, streamResult, runMaxTurns, maxTurnsOverride,
			maxMsOverride, currentRunTurns, provider, providerConfig,
		});
	}
	setBackgroundExitListener(null);
	if (!streamInput) process.exit(exitCode);
	const nextPrompt = await streamInput.nextMessage();
	if (nextPrompt === null) return await finishStream(exitCode);
	// The host may still hold this message in its own queue: say it was
	// taken in, so it is not sent again as a new run.
	process.stdout.write(`${JSON.stringify({ type: "steered", content: nextPrompt })}\n`);
	prompt = nextPrompt;
	streamTurn++;
	}
}

// Crash-safety: log unexpected errors to crash.log and exit (headless has no
// TUI/Ink to unmount, but the log persists the evidence for post-mortem).
process.on("uncaughtException", (err) => {
	const detail =
		err instanceof Error ? (err.stack ?? err.message) : String(err);
	const dir = join(homedir(), ".svelka");
	try {
		mkdirSync(dir, { recursive: true });
		appendFileSync(
			join(dir, "crash.log"),
			`[${new Date().toISOString()}] ${detail}\n`,
		);
	} catch {
		/* best-effort */
	}
	process.stderr.write(`[fatal] ${detail}\n`);
	process.exit(1);
});
process.on("unhandledRejection", (reason) => {
	process.emit(
		"uncaughtException",
		reason instanceof Error ? reason : Error(String(reason)),
	);
});

main().catch((err) => {
	// A missing-key error is expected first-run state, not a crash: print the
	// onboarding message plainly, without the scary "[fatal]" prefix.
	if (err && (err as { isCredentialsError?: boolean }).isCredentialsError) {
		process.stderr.write(`${err.message}\n`);
		process.exit(1);
	}
	process.stderr.write(
		`[fatal] ${err instanceof Error ? err.message : String(err)}\n`,
	);
	process.exit(1);
});
