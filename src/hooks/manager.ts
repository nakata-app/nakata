// Svelka HookManager, runs the configured hooks for a lifecycle event and
// folds their decisions into a single HookOutcome. Wired into the query
// orchestrator (PreToolUse/PostToolUse/PreCompact/Stop/Notification) and the
// headless entrypoint (SessionStart/UserPromptSubmit/SessionEnd). The engine
// (runAgent) is NEVER touched.

import { matchesTool } from "./matcher.ts";
import { runHookCommand, type RunHookResult } from "./runner.ts";
import {
	TOOL_EVENTS,
	type HookCommand,
	type HookEvent,
	type HookJsonOutput,
	type HookMatcherGroup,
	type HookOutcome,
	type HookSettings,
} from "./types.ts";

export interface HookManagerDeps {
	settings: HookSettings;
	cwd: string;
	/** Env handed to every hook process (the user's own trusted commands). */
	env: Record<string, string>;
	sessionId: string;
	transcriptPath: string;
	signal?: AbortSignal;
	/** Sink for non-blocking hook diagnostics. Defaults to stderr. */
	onMessage?: (msg: string) => void;
	/**
	 * Optional in-process hook engine (plugins). When present, every `run`
	 * also executes the matching plugin hooks and folds their JSON decisions
	 * into the same outcome. This is the bridge that keeps plugin hooks and
	 * shell-command hooks on one decision path.
	 */
	plugins?: PluginEngine;
}

/** The plugin-hook surface HookManager needs, decoupled from plugins internals. */
export interface PluginEngine {
	/** Execute every plugin hook registered for `event`. Never rejects. */
	executeHook(
		event: HookEvent,
		ctx: { sessionId: string; cwd: string },
		input: Record<string, unknown>,
	): Promise<HookJsonOutput[]>;
}

const EMPTY_OUTCOME = (): HookOutcome => ({
	blocked: false,
	approved: false,
	stop: false,
	messages: [],
});

function resolvePeerActivity(env: Record<string, string>): string | undefined {
	const raw = env.SVELKA_PEER_ACTIVITY ?? env.PEER_ACTIVITY;
	const text = raw?.trim();
	return text ? text : undefined;
}

export class HookManager {
	constructor(private readonly deps: HookManagerDeps) {}

	/** True if any event has a configured hook (cheap fast-path guard). */
	get hasAnyHooks(): boolean {
		return Object.values(this.deps.settings).some(
			(groups) => Array.isArray(groups) && groups.length > 0,
		);
	}

	/**
	 * Run every hook configured for `event` (in declaration order) and fold the
	 * results into one outcome. `payload` carries the event-specific fields
	 * (e.g. tool_name/tool_input); `toolName` selects matcher groups for the
	 * tool-lifecycle events. Never throws.
	 */
	async run(
		event: HookEvent,
		payload: Record<string, unknown> = {},
		toolName?: string,
	): Promise<HookOutcome> {
		const outcome = EMPTY_OUTCOME();

		const groups = this.deps.settings[event];
		const hasShellCommands = Array.isArray(groups) && groups.length > 0;
		if (!hasShellCommands && !this.deps.plugins) return outcome;

		const commands = hasShellCommands
			? this.selectCommands(event, groups as HookMatcherGroup[], toolName)
			: [];
		if (commands.length === 0 && !this.deps.plugins) return outcome;

		const activity = resolvePeerActivity(this.deps.env);
		const input: Record<string, unknown> = {
			...payload,
			session_id: this.deps.sessionId,
			transcript_path: this.deps.transcriptPath,
			cwd: this.deps.cwd,
			hook_event_name: event,
			...(activity ? { peer_activity: activity } : {}),
		};
		// A root serializer could otherwise replace the authoritative envelope.
		if (typeof input["toJSON"] === "function") delete input["toJSON"];

		const reasons: string[] = [];
		const contexts: string[] = [];
		const results = await Promise.all(
			commands.map(async (cmd) => {
				try {
					return {
						result: await runHookCommand(cmd, input, {
							cwd: this.deps.cwd,
							env: this.deps.env,
							signal: this.deps.signal,
						}),
					};
				} catch (error) {
					// runHookCommand is designed never to reject; this is belt-and-braces.
					return { error };
				}
			}),
		);
		for (const item of results) {
			if ("error" in item) {
				this.message(outcome, `[hook:${event}] runner threw: ${String(item.error)}`);
				continue;
			}

			this.fold(event, item.result as RunHookResult, outcome, reasons, contexts);
		}

		// In-process plugin hooks fold onto the same outcome. A plugin block
		// counts exactly like a shell hook's JSON block, so ordering between the
		// two engines never weakens the decision.
		if (this.deps.plugins) {
			try {
				const pluginOutputs = await this.deps.plugins.executeHook(event, {
					sessionId: this.deps.sessionId,
					cwd: this.deps.cwd,
				}, input);
				for (const json of pluginOutputs) {
					this.foldPlugin(event, json, outcome, reasons, contexts);
				}
			} catch (error) {
				// executeHook is designed never to reject; belt-and-braces.
				this.message(outcome, `[hook:${event}] plugin engine threw: ${String(error)}`);
			}
		}

		// Dedupe: a hook that both exits 2 (stderr reason) and prints
		// {"decision":"block","reason":...} would otherwise double the same line.
		if (reasons.length > 0) outcome.reason = [...new Set(reasons)].join("\n");
		if (contexts.length > 0) outcome.additionalContext = contexts.join("\n");
		return outcome;
	}

	// ── internals ──────────────────────────────────────────────────────────────

	/**
	 * Pick the command hooks that apply. For tool events, filter groups by their
	 * matcher against `toolName`; for non-tool events every group runs.
	 */
	private selectCommands(
		event: HookEvent,
		groups: HookMatcherGroup[],
		toolName?: string,
	): HookCommand[] {
		const filterByMatcher = TOOL_EVENTS.has(event) && toolName !== undefined;
		const out: HookCommand[] = [];
		for (const group of groups) {
			if (filterByMatcher && !matchesTool(group.matcher, toolName!)) continue;
			for (const h of group.hooks ?? []) {
				if (h && h.type === "command" && typeof h.command === "string") {
					out.push(h);
				}
			}
		}
		return out;
	}

	private message(outcome: HookOutcome, m: string): void {
		outcome.messages.push(m);
		(this.deps.onMessage ?? ((s) => process.stderr.write(s + "\n")))(m);
	}

	/** Fold one hook result into the running outcome. */
	private fold(
		event: HookEvent,
		res: RunHookResult,
		outcome: HookOutcome,
		reasons: string[],
		contexts: string[],
	): void {
		if (res.spawnError) {
			this.message(outcome, `[hook:${event}] failed to run: ${res.spawnError}`);
			return;
		}
		if (res.timedOut) {
			this.message(outcome, `[hook:${event}] timed out`);
			return;
		}
		if (res.aborted) {
			// Distinct from a clean empty exit: surface it rather than silently
			// folding it as a no-op (an aborted hook contributes no decision).
			this.message(outcome, `[hook:${event}] aborted`);
			return;
		}
		if (res.truncated) {
			this.message(
				outcome,
				`[hook:${event}] output exceeded cap and was truncated; structured output ignored`,
			);
		}

		const json = res.json;

		// continue=false → request loop stop.
		if (json?.continue === false) {
			outcome.stop = true;
			if (json.stopReason) outcome.stopReason = json.stopReason;
		}

		// Blocking via exit code 2 (stderr is the reason).
		if (res.exitCode === 2) {
			outcome.blocked = true;
			const r = (res.stderr.trim() || json?.reason?.trim() || "").trim();
			if (r) reasons.push(r);
		}

		// Blocking / approval via JSON decision channels.
		if (json) {
			if (json.decision === "block") {
				outcome.blocked = true;
				if (json.reason?.trim()) reasons.push(json.reason.trim());
			} else if (json.decision === "approve") {
				// Legacy CC approve channel, equivalent to permissionDecision "allow".
				outcome.approved = true;
			}
			const pd = json.hookSpecificOutput?.permissionDecision;
			if (pd === "deny") {
				outcome.blocked = true;
				const r = (
					json.hookSpecificOutput?.permissionDecisionReason ??
					json.reason ??
					""
				).trim();
				if (r) reasons.push(r);
			} else if (pd === "allow") {
				outcome.approved = true;
			}
			const ctx = json.hookSpecificOutput?.additionalContext;
			if (ctx?.trim()) contexts.push(ctx.trim());
			if (event === "PreToolUse") {
				this.mergeUpdatedInput(outcome, json.hookSpecificOutput?.updatedInput);
				this.mergeUpdatedInput(outcome, json.overwrite);
			}
			if (event === "PreCompact" && typeof json.custom_instructions === "string") {
				const instructions = json.custom_instructions.trim().slice(0, 16_000);
				if (instructions) contexts.push(instructions);
			}
		}

		// Non-blocking, non-zero exit → surface stderr to the user only.
		if (res.exitCode !== 0 && res.exitCode !== 2 && res.exitCode !== null) {
			this.message(
				outcome,
				`[hook:${event}] exit ${res.exitCode}: ${res.stderr.trim()}`,
			);
		}

	// Plain (non-JSON) success stdout on the context-injecting events is
	// treated as additionalContext
	// UserPromptSubmit/SessionStart).
	if (
		res.exitCode === 0 &&
		!res.truncated &&
		!json &&
		res.stdout.trim() &&
		(event === "UserPromptSubmit" || event === "SessionStart")
	) {
		contexts.push(res.stdout.trim());
	}
}

	/**
	 * Fold one plugin-engine JSON output into the running outcome. Mirrors the
	 * decision channels of a shell hook's structured output (see `fold`): a
	 * plugin can stop the loop, block a tool call, or inject context, but it
	 * cannot fabricate an approval beyond the same JSON shape a hook would.
	 */
	private foldPlugin(
		event: HookEvent,
		json: HookJsonOutput,
		outcome: HookOutcome,
		reasons: string[],
		contexts: string[],
	): void {
		if (json.continue === false) {
			outcome.stop = true;
			if (json.stopReason) outcome.stopReason = json.stopReason;
		}

		if (json.decision === "block") {
			outcome.blocked = true;
			if (json.reason?.trim()) reasons.push(json.reason.trim());
		} else if (json.decision === "approve") {
			outcome.approved = true;
		}

		const pd = json.hookSpecificOutput?.permissionDecision;
		if (pd === "deny") {
			outcome.blocked = true;
			const r = (
				json.hookSpecificOutput?.permissionDecisionReason ??
				json.reason ??
				""
			).trim();
			if (r) reasons.push(r);
		} else if (pd === "allow") {
			outcome.approved = true;
		}

		const ctx = json.hookSpecificOutput?.additionalContext;
		if (ctx?.trim()) contexts.push(ctx.trim());
		if (event === "PreToolUse") {
			this.mergeUpdatedInput(outcome, json.hookSpecificOutput?.updatedInput);
			this.mergeUpdatedInput(outcome, json.overwrite);
		}
		if (event === "PreCompact" && typeof json.custom_instructions === "string") {
			const instructions = json.custom_instructions.trim().slice(0, 16_000);
			if (instructions) contexts.push(instructions);
		}
		if (json.suppressOutput) {
			outcome.messages.push(`[plugin:${event}] suppressed output`);
		}
	}

	private mergeUpdatedInput(outcome: HookOutcome, patch: unknown): void {
		if (!patch || typeof patch !== "object" || Array.isArray(patch)) return;
		const dest = outcome.updatedInput ?? (outcome.updatedInput = {});
		for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
			if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
			dest[key] = value;
		}
	}
}
