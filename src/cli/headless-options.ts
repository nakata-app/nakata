// Headless argument policy; deliberately independent of provider and session bootstrap.
import { readFileSync } from "node:fs";
import type { BotPolicy } from "../bots/scope.ts";
import { PERMISSION_MODES, type PermissionConfig, type PermissionMode } from "../permission/types.ts";

/**
 * Headless output format: "text" (default, human-readable
 * stream on stdout), "json" (suppress the stream; emit ONE result object on
 * stdout at the end, so a pipeline can `| jq .result` / read .session_id for a
 * follow-up --resume), or "stream-json" (emit every engine event as one NDJSON
 * line on stdout, terminated by exactly one result line). An unknown value is
 * a hard error.
 */
export function resolveOutputFormat(): "text" | "json" | "stream-json" {
	const args = process.argv.slice(2);
	const i = args.findIndex((a) => a === "--output-format");
	if (i === -1) return "text";
	const v = args[i + 1];
	if (v === "json" || v === "text" || v === "stream-json") return v;
	process.stderr.write(
		`error: --output-format must be 'text', 'json' or 'stream-json'${v ? ` (got '${v}')` : ""}.\n`,
	);
	process.exit(2);
}

/**
 * --permission-mode <mode> / --allowedTools <list> / --disallowedTools <list>
 *. Tool lists are comma- or space-separated and use the same
 * entry syntax as settings.permissions.allow/deny, the CLI values are appended
 * to whatever the settings cascade already loaded. An unknown mode or a flag
 * with no value is a hard error.
 */
export function resolvePermissionFlags(): {
	mode?: PermissionMode;
	allow: string[];
	deny: string[];
	onlyTools?: string[];
} {
	const args = process.argv.slice(2);
	const valueAfter = (flag: string): string | null => {
		const i = args.findIndex((a) => a === flag);
		if (i === -1) return null;
		const v = args[i + 1];
		if (v && !v.startsWith("-")) return v;
		process.stderr.write(`error: ${flag} requires a value.\n`);
		process.exit(2);
	};
	// Split on commas ONLY, a rule's content legitimately contains spaces (e.g.
	// "Bash(git push:*)"), so whitespace cannot be a separator. Multiple rules are
	// comma-separated: --disallowedTools "Bash(git push:*),Read".
	const splitList = (s: string): string[] =>
		s
			.split(",")
			.map((x) => x.trim())
			.filter(Boolean);

	const flagMode = valueAfter("--permission-mode");
	if (flagMode && !(PERMISSION_MODES as readonly string[]).includes(flagMode)) {
		process.stderr.write(
			`error: --permission-mode must be one of: ${PERMISSION_MODES.join(", ")}.\n`,
		);
		process.exit(2);
	}
	// --dangerously-skip-permissions: explicit aggressive alias for bypassPermissions,
	// matching the naming used by other agents. Wins over --permission-mode if both
	// are present. Absolute deny rules STILL apply, the engine checks hard-deny before bypass.
	const mode = args.includes("--dangerously-skip-permissions")
		? "bypassPermissions"
		: flagMode;
	const allow = valueAfter("--allowedTools");
	const deny = valueAfter("--disallowedTools");
	const only = valueAfter("--only-tools");
	return {
		mode: mode ? (mode as PermissionMode) : undefined,
		allow: allow ? splitList(allow) : [],
		deny: deny ? splitList(deny) : [],
		onlyTools: only ? splitList(only) : undefined,
	};
}

/**
 * --max-turns <n>: cap the agentic loop for this run (runaway / cost control in
 * automation). Returns undefined when absent (engine keeps its default). Must be
 * a positive integer; anything else is a hard error.
 */
export function resolveMaxTurns(): number | undefined {
	const args = process.argv.slice(2);
	const i = args.findIndex((a) => a === "--max-turns");
	if (i !== -1) {
		const v = args[i + 1];
		const n = Number(v);
		if (!v || !Number.isInteger(n) || n < 1) {
			process.stderr.write(
				`error: --max-turns requires a positive integer${v ? ` (got '${v}')` : ""}.\n`,
			);
			process.exit(2);
		}
		return n;
	}
	// SVELKA_EVAL_MAX_TURNS: the evolution evaluator / AGI live arm sets this
	// to bound a harness run. Without it the budget env is dead: the child
	// would loop until the wall-clock timeout instead of the turn cap.
	const env = process.env.SVELKA_EVAL_MAX_TURNS;
	if (env) {
		const n = Number(env);
		if (Number.isInteger(n) && n >= 1) return n;
	}
	return undefined;
}

/**
 * --max-time <seconds> (or SVELKA_MAX_TIME): wall-clock budget for the agent loop
 * (Auto Mode Timer / runaway guard). Returns milliseconds, or undefined for no limit.
 * The flag wins over the env var; a non-positive / non-numeric value is a hard error.
 */
export function resolveMaxMs(): number | undefined {
	const args = process.argv.slice(2);
	const i = args.findIndex((a) => a === "--max-time");
	let secs: number | undefined;
	if (i !== -1) {
		const v = args[i + 1];
		const n = Number(v);
		if (!v || !Number.isFinite(n) || n <= 0) {
			process.stderr.write(
				`error: --max-time requires a positive number of seconds${v ? ` (got '${v}')` : ""}.\n`,
			);
			process.exit(2);
		}
		secs = n;
	} else if (process.env.SVELKA_MAX_TIME) {
		const n = Number(process.env.SVELKA_MAX_TIME);
		if (Number.isFinite(n) && n > 0) secs = n;
	}
	return secs !== undefined ? Math.round(secs * 1000) : undefined;
}

/**
 * --append-system-prompt <text>: extra instructions appended to the system
 * prompt for this run (steer behaviour without editing a file). Returns null
 * when absent. A value starting with "-" is treated as a missing value, same
 * guard as every other value flag, so `--append-system-prompt -p "..."` does not
 * silently swallow the `-p`. (A literal append value that starts with "-" must
 * therefore be phrased without a leading dash.)
 */
export function resolveAppendSystemPrompt(): string | null {
	const args = process.argv.slice(2);
	const i = args.findIndex((a) => a === "--append-system-prompt");
	if (i === -1) return null;
	const v = args[i + 1];
	if (typeof v === "string" && v.length > 0 && !v.startsWith("-")) return v;
	process.stderr.write("error: --append-system-prompt requires a value.\n");
	process.exit(2);
}

/**
 * --json-schema <SCHEMA>: constrain the run's final output to a JSON value
 * matching SCHEMA (a JSON Schema string). Implies --output-format json. The
 * schema is validated as parseable JSON up front (a malformed schema is a hard
 * error before any model call), then handed to the model as a system
 * instruction plus the StructuredOutput tool for self-validation. Returns the
 * parsed schema object, or null when the flag is absent.
 */
export function resolveJsonSchema(): Record<string, unknown> | null {
	const args = process.argv.slice(2);
	const i = args.findIndex((a) => a === "--json-schema");
	if (i === -1) return null;
	const v = args[i + 1];
	// Same leading-dash guard as every other value flag; a JSON Schema always
	// starts with "{", so this never rejects a legitimate value.
	if (typeof v !== "string" || v.length === 0 || v.startsWith("-")) {
		process.stderr.write(
			'error: --json-schema requires a JSON Schema string (e.g. --json-schema \'{"type":"object"}\').\n',
		);
		process.exit(2);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(v);
	} catch (e) {
		process.stderr.write(
			`error: --json-schema is not valid JSON: ${e instanceof Error ? e.message : String(e)}\n`,
		);
		process.exit(2);
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		process.stderr.write(
			"error: --json-schema must be a JSON object (a JSON Schema), not an array or scalar.\n",
		);
		process.exit(2);
	}
	return parsed as Record<string, unknown>;
}

/** --model <id> (alias -m): override the model for this run. Returns null when absent.
 *  SVELKA_EVAL_MODEL is the harness-injected model id (evolution evaluator /
 *  AGI live arm); the flag wins over the env var. */
export function resolveModelArg(): string | null {
	const args = process.argv.slice(2);
	const i = args.findIndex((a) => a === "--model" || a === "-m");
	if (i !== -1) {
		const v = args[i + 1];
		if (v && !v.startsWith("-")) return v;
		process.stderr.write(
			"error: --model requires a model id (e.g. --model deepseek-v4-pro).\n",
		);
		process.exit(2);
	}
	const env = process.env.SVELKA_EVAL_MODEL;
	if (env && env.trim()) return env.trim();
	return null;
}

export function hasFlag(flag: string): boolean {
	return process.argv.slice(2).includes(flag);
}

export function stopAutoResumeTarget(): string | null {
	const args = process.argv.slice(2);
	const i = args.findIndex((a) => a === "--stop-auto-resume");
	if (i === -1) return null;
	const id = args[i + 1];
	if (!id || id.startsWith("-")) {
		process.stderr.write("error: --stop-auto-resume requires a session id.\n");
		process.exit(2);
	}
	return id;
}

/**
 * --bot-policy <file>: run as a bot (see src/bots/scope.ts). The file names
 * the approval queue and the calls that must wait in it. A missing or
 * malformed policy is a hard error: a bot must never run unconstrained.
 */
export function resolveBotPolicy(): BotPolicy | null {
	const args = process.argv.slice(2);
	const i = args.indexOf("--bot-policy");
	if (i === -1) return null;
	const path = args[i + 1];
	try {
		if (!path || path.startsWith("-")) throw new Error("requires a file path");
		const policy = JSON.parse(readFileSync(path, "utf8")) as BotPolicy;
		if (!policy.approvalDir || !policy.runId || !Array.isArray(policy.askTools) || !Array.isArray(policy.askPatterns)) {
			throw new Error("missing approvalDir, runId, askTools or askPatterns");
		}
		return policy;
	} catch (error) {
		process.stderr.write(`error: --bot-policy: ${error instanceof Error ? error.message : String(error)}\n`);
		process.exit(2);
	}
}

/**
 * Fold a bot policy into the run's permission config. Every owner-approval
 * rule (the bot's ask list and its outward actions) is an ask pattern, which
 * the engine checks before any mode, and nothing but the owner answers it:
 * auto mode is off and hooks cannot approve, whatever settings say.
 */
export function applyBotPolicy(config: PermissionConfig, policy: BotPolicy): PermissionConfig {
	const exact = (tool: string) => `^${tool.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;
	config.askPatterns = [
		...(config.askPatterns ?? []),
		...policy.askTools.map((tool) => ({ tool: exact(tool), why: "is on this bot's ask list" })),
		...policy.askPatterns,
	];
	config.autoApprove = undefined;
	config.hooksMayApprove = false;
	return config;
}
