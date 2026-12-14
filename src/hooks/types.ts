// Svelka hook system, types.
//
// A hook is a user-configured shell command fired at a lifecycle point. The
// command receives a JSON event payload on stdin and influences control flow
// via its exit code and/or a JSON object printed to stdout.
//
// Implemented events, every one has a REAL call site in the loop (no dead
// events): SessionStart, UserPromptSubmit, PreToolUse, PostToolUse,
// Notification, PreCompact, Stop, SubagentStop, SessionEnd.
//
// Only the `command` hook type is implemented. prompt/agent/http types from the architecture plan are intentionally
// NOT implemented here, wiring them now would be speculative dead code.

export type HookEvent =
	| "SessionStart"
	| "UserPromptSubmit"
	| "PreToolUse"
	| "PostToolUse"
	| "Notification"
	| "PreCompact"
	| "Stop"
	| "SubagentStop"
	| "SessionEnd";

export const HOOK_EVENTS: readonly HookEvent[] = [
	"SessionStart",
	"UserPromptSubmit",
	"PreToolUse",
	"PostToolUse",
	"Notification",
	"PreCompact",
	"Stop",
	"SubagentStop",
	"SessionEnd",
] as const;

/** Tool-lifecycle events whose matcher groups filter by tool name. */
export const TOOL_EVENTS: ReadonlySet<HookEvent> = new Set<HookEvent>([
	"PreToolUse",
	"PostToolUse",
]);

/** A single hook command definition (one entry of a group's `hooks` array). */
export interface HookCommand {
	/** Only "command" is supported. Other values are skipped. */
	type: "command";
	/** The shell command line to run. */
	command: string;
	/** Per-hook timeout in milliseconds. Default 60_000. */
	timeout?: number;
}

/** A matcher group under an event: an optional matcher + its hook commands. */
export interface HookMatcherGroup {
	/**
	 * Tool-name matcher for PreToolUse/PostToolUse. Compiled to an anchored
	 * RegExp ("Edit|Write", "Notebook.*", exact names). "*"/""/undefined match
	 * every tool. Ignored for non-tool events (those groups always run).
	 */
	matcher?: string;
	hooks: HookCommand[];
}

/** The `hooks` block of settings: event name → matcher groups. */
export type HookSettings = Partial<Record<HookEvent, HookMatcherGroup[]>>;
/** Parsed JSON a hook may print to stdout to influence control flow. */
export interface HookJsonOutput {
	/** PreCompact: trusted local hook guidance for the summary request. */
	custom_instructions?: string;
	/** If false, the agent loop should stop after hooks finish. Default true. */
	continue?: boolean;
	/** Reason surfaced to the user when continue=false. */
	stopReason?: string;
	/** Suppress showing this hook's stdout in the transcript. */
	suppressOutput?: boolean;
	/** Common decision channel: "approve" | "block". */
	decision?: "approve" | "block";
	/** Reason for the decision (fed back to the model on block). */
	reason?: string;
	/** PreToolUse: partial argument overrides merged onto tool_input before permission & execution. */
	overwrite?: Record<string, unknown>;
	/** Event-scoped structured output. */
	hookSpecificOutput?: {
		hookEventName?: string;
		/** PreToolUse: explicit permission decision. */
		permissionDecision?: "allow" | "deny" | "ask";
		permissionDecisionReason?: string;
		/** PreToolUse: partial argument overrides merged onto tool_input before permission & execution. */
		updatedInput?: Record<string, unknown>;
		/** UserPromptSubmit / SessionStart: extra context to inject. */
		additionalContext?: string;
	};
}

/** The aggregated outcome of running all hooks for one event. */
export interface HookOutcome {
	/** True if any hook blocked (exit 2, decision "block", or permissionDecision "deny"). */
	blocked: boolean;
	/** True if any hook explicitly approved (PreToolUse permissionDecision "allow"). */
	approved: boolean;
	/** Combined reason text from blocking hooks (fed back to the model). */
	reason?: string;
	/** True if any hook requested the loop stop (continue=false). */
	stop: boolean;
	stopReason?: string;
	/** Concatenated additionalContext from hooks (UserPromptSubmit/SessionStart). */
	additionalContext?: string;
	/** PreToolUse: merged argument overrides returned by hooks (updatedInput / overwrite). */
	updatedInput?: Record<string, unknown>;
	/** Non-blocking diagnostics to surface to the user (not the model). */
	messages: string[];
}
