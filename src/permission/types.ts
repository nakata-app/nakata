// Svelka PermissionEngine, pure type definitions.
// No runtime deps, no SDK imports, no bun-specific APIs.

import type { ToolCall } from "../types/core.ts";

// ── Modes ────────────────────────────────────────────────────────────────────

export const PERMISSION_MODES = [
	"default",
	"autoMode",
	"acceptEdits",
	"plan",
	"bypassPermissions",
	"dontAsk",
] as const;

export type PermissionMode = (typeof PERMISSION_MODES)[number];

// ── Behaviors ────────────────────────────────────────────────────────────────

export type PermissionBehavior = "allow" | "deny" | "ask";

// ── Rules ─────────────────────────────────────────────────────────────────────

/**
 * A permission rule value, tool name plus optional content pattern.
 * Examples: { toolName: "Bash", ruleContent: "npm:*" }, { toolName: "Edit" }
 */
export type PermissionRuleValue = {
	toolName: string;
	ruleContent?: string;
};
// ── Decision ──────────────────────────────────────────────────────────────────

/**
 * The result of checkPermission().
 * - allow: auto-approved, proceed immediately.
 * - deny: blocked, surface an error to the model.
 * - ask: caller must prompt the user; engine made no UI call.
 */
export type PermissionDecision =
	| { behavior: "allow"; reason?: string; updatedInput?: unknown }
	| { behavior: "deny"; reason: string }
	| {
			behavior: "ask";
			reason: string;
			/** Plain-language why, for the approval prompt. */
			note?: string;
			/** True ONLY when autoMode was active and this ask came from Step 13 default fallthrough (never explicit ask/deny/plan/dontAsk/externalWrite). */
			autoModeEligible?: boolean;
			/** Stage 1 deterministic classifier reason when autoModeEligible is true. */
			autoModeStage1Reason?: string;
	  };

// ── Config ────────────────────────────────────────────────────────────────────

/**
 * Permission configuration block (mirrors settings.permissions shape).
 * Passed directly to checkPermission(); not hard-imported from disk.
 */
export type PermissionConfig = {
	/** Current permission mode. Default: "default". */
	mode?: PermissionMode;

	/**
	 * Allow-list rule strings (e.g. "Bash", "Edit(//team/**)", "Bash(npm:*)").
	 * Loaded from settings.permissions.allow.
	 */
	allow?: string[];

	/**
	 * Deny-list rule strings.
	 * Loaded from settings.permissions.deny.
	 */
	deny?: string[];

	/**
	 * Ask-list rule strings (e.g. "mcp__github__create_pull_request(repo:acme*)", "Bash(git push:*)").
	 * Loaded from settings.permissions.ask. Evaluated after deny and before allow.
	 */
	ask?: string[];
	onlyTools?: string[];

	/**
	 * Structured rule blocks (path globs, shell rules, tool-name rules).
	 * Provided when callers need finer-grained config.
	 */
	rules?: PermissionRules;

	/**
	 * Auto mode (fail-safe allowlist classifier) — the CANONICAL field for
	 * automatic permission approval. When { enabled: true }, the engine's DEFAULT
	 * fallback ask (no rule matched, no special mode) is upgraded to "allow" ONLY
	 * for tool calls a deterministic classifier deems safe (classify-safe in-cwd
	 * file edits, filesystem/read-only bash, read-only web). A `risky` verdict and
	 * every unrecognised tool (Agent/MCP/unknown/arbitrary bash) fall through to
	 * ask — there is no blanket allow. It NEVER overrides an explicit
	 * allow/deny/ask rule or a special mode, and deny stays absolute. Off by
	 * default. Read only via isAutoApprovalActive(); set from any entry point
	 * (SVELKA_AUTO_MODE=1, --auto/--auto-mode, settings.permissions.mode =
	 * "autoMode", TUI Shift+Tab) which all normalize into this one field.
	 */
	autoApprove?: {
		enabled?: boolean;
		/** Enable Stage 2 background LLM guardrail for ambiguous default-ask calls (default true when a classifier is wired). */
		llmClassifier?: boolean;
		/** Optional override model for the Stage 2 classifier. */
		classifierModel?: string;
		/** Optional timeout in ms for the Stage 2 classifier (default 4500ms). */
		classifierTimeoutMs?: number;
	};

	/**
	 * Calls that must ask even when an allow rule or mode would let them run
	 * (a bot's outward actions: push, delete, send). Checked right after the
	 * hard deny list, so only a deny outranks them.
	 */
	askPatterns?: AskPattern[];

	/**
	 * false: a PreToolUse hook's "allow" no longer answers an ask; only the
	 * owner can (bot runs, whose own folder could otherwise grow a hook that
	 * approves its next run's outward actions).
	 */
	hooksMayApprove?: boolean;
};

export type AskPattern = {
	/** Regex on the tool name. */
	tool: string;
	/** Case-insensitive regex on the Bash command (JSON input for other tools). */
	match?: string;
	/** Plain-language reason shown in the approval prompt. */
	why: string;
};

export type PermissionRules = {
	/** File-path glob rules for Edit/Write/Read tools. */
	pathRules?: PathRule[];
	/** Bash command prefix/pattern rules. */
	shellRules?: ShellRule[];
	/** Whole-tool-name rules. */
	toolRules?: ToolRule[];
};

export type PathRule = {
	behavior: PermissionBehavior;
	/** Glob pattern (supports **, *, ?, ~/... and // for fs-root). */
	pattern: string;
	/** Which file tools this rule applies to: "edit" (Edit/Write/MultiEdit) or "read" (Read). */
	toolType: "edit" | "read";
};

export type ShellRule = {
	behavior: PermissionBehavior;
	/** Rule content: "npm:*" (prefix), "git status" (exact), or "rm *" (wildcard). */
	content: string;
};

export type ToolRule = {
	behavior: PermissionBehavior;
	/** Exact tool name to match. */
	toolName: string;
};

// ── Context ───────────────────────────────────────────────────────────────────

/**
 * Runtime context for a single permission check.
 * Provides the working directory (for path containment) and the tool call.
 */
export type PermissionContext = {
	/** Absolute path of the current working directory. */
	cwd: string;
	/** Optional additional working directories that are in scope. */
	additionalWorkingDirs?: string[];
	/** Whether the tool is marked read-only (from the Tool registry). */
	toolIsReadOnly?: boolean;
};

// Re-export ToolCall so engine.ts imports from one place.
export type { ToolCall };
