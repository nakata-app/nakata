// Svelka Director-Zeus, Zeus worker profiles. A "Zeus" is a bare, single-shot
// worker: a minimal prompt
// (~150 tokens), a restricted read-only-ish toolset (2-5 tools), a turn cap, no
// conversation/memory/user-interaction. The Director (the main agent) decomposes
// a task, dispatches independent Zeus workers in parallel, and synthesises the
// results. Token economy: a Zeus carries a ~150-token prompt instead of the full
// ~8000-token system prompt, so mechanical work (grep/read/test/review) is cheap.

export type ZeusProfileName =
	| "scout"
	| "reader"
	| "searcher"
	| "tester"
	| "linter"
	| "webscout"
	| "verifier"
	| "reviewer"
	| "editor";

// ── Nest profiles: recursive tree-orchestration workers ──────────────────────
// A "Nest" worker is like a Zeus but may spawn child workers via the Nest tool.
// Profiles mirror Zeus profiles but include "Nest" so workers can recurse.

export type NestProfileName =
	| "nest-scout"
	| "nest-reader"
	| "nest-searcher"
	| "nest-tester"
	| "nest-verifier"
	| "nest-reviewer";

export interface ZeusProfile {
	name: ZeusProfileName;
	/** The tools this Zeus may use, further intersected at dispatch time with
	 * each tool's own `zeusEligible` opt-in flag (see tools/types.ts). A tool
	 * listed here that never sets `zeusEligible: true` is silently dropped. */
	tools: string[];
	/** Hard turn cap for this profile's nested loop. */
	maxTurns: number;
}

export interface NestProfile {
	name: NestProfileName;
	/** Tools this Nest worker may use, same `zeusEligible` intersection as
	 * ZeusProfile. Includes "Nest" for recursive dispatch. */
	tools: string[];
	/** Hard turn cap for this profile's nested loop. */
	maxTurns: number;
}

// Turn caps: the old 3-6 range starved real work (a reviewer greping+reading a
// repo burns 6 turns before it can conclude → chronic UNVERIFIED/max-turns
// noise). Caps are a safety net now, not a cliff: runZeus salvages partial
// output and the idle timer reaps genuine hangs, so generous caps cost nothing
// on the happy path. Search profiles (scout/searcher/reader) got another bump
// (2026-08): a repo-wide search on a large tree burns 10+ turns before it can
// conclude, and hitting the cap mid-search produced "max turns exceeded" with
// 0% confidence instead of a report.
export const ZEUS_PROFILES: Record<ZeusProfileName, ZeusProfile> = {
	scout: { name: "scout", tools: ["Grep", "Glob", "Read"], maxTurns: 30 },
	reader: { name: "reader", tools: ["Read", "Glob"], maxTurns: 35 },
	searcher: { name: "searcher", tools: ["Grep", "Glob"], maxTurns: 35 },
	tester: { name: "tester", tools: ["Bash"], maxTurns: 20 },
	linter: { name: "linter", tools: ["Bash"], maxTurns: 12 },
	webscout: { name: "webscout", tools: ["WebSearch", "WebFetch"], maxTurns: 25 },
	verifier: { name: "verifier", tools: ["Read", "Bash"], maxTurns: 24 },
	reviewer: { name: "reviewer", tools: ["Read", "Grep"], maxTurns: 24 },
	// Legacy/internal mutation profile. It is deliberately excluded from
	// ZEUS_READONLY_PROFILE_NAMES, Fleet, Workflow, and public Zeus dispatch.
	// Durable mutations belong to SwarmStart, which serializes writes and inserts
	// an independent verifier barrier. Keep this profile only for compatibility
	// with internal type surfaces that still understand the name.
	editor: {
		name: "editor",
		tools: ["Glob", "Grep", "Read", "Bash", "Write", "Edit", "MultiEdit"],
		maxTurns: 30,
	},
};

export const ZEUS_PROFILE_NAMES = Object.keys(
	ZEUS_PROFILES,
) as ZeusProfileName[];

/** Profiles safe for concurrent Director/Fleet fan-out. Mutation-capable
 * profiles are intentionally excluded and must use serialized Swarm execution. */
export const ZEUS_READONLY_PROFILE_NAMES = ZEUS_PROFILE_NAMES.filter(
	(name): name is Exclude<ZeusProfileName, "editor"> => name !== "editor",
);

export const NEST_PROFILES: Record<NestProfileName, NestProfile> = {
	"nest-scout": {
		name: "nest-scout",
		tools: ["Grep", "Glob", "Read", "Nest"],
		maxTurns: 30,
	},
	"nest-reader": {
		name: "nest-reader",
		tools: ["Read", "Glob", "Nest"],
		maxTurns: 35,
	},
	"nest-searcher": {
		name: "nest-searcher",
		tools: ["Grep", "Glob", "Nest"],
		maxTurns: 35,
	},
	"nest-tester": { name: "nest-tester", tools: ["Bash", "Nest"], maxTurns: 20 },
	"nest-verifier": {
		name: "nest-verifier",
		tools: ["Read", "Bash", "Nest"],
		maxTurns: 24,
	},
	"nest-reviewer": {
		name: "nest-reviewer",
		tools: ["Read", "Grep", "Nest"],
		maxTurns: 24,
	},
};

export const NEST_PROFILE_NAMES = Object.keys(
	NEST_PROFILES,
) as NestProfileName[];

/**
 * Cap on Zeus workers per parallel dispatch, a runaway / cost guard. Single
 * source of truth: the Zeus dispatcher enforces it, and the workflow brief
 * quotes it, so the two can never drift apart.
 */
export const MAX_ZEUS_PER_DISPATCH = 12;

/**
 * Max children per Nest dispatch (per worker), a cost/runaway guard.
 * Workers at each node may fan out up to this many children.
 */
export const MAX_NEST_PER_DISPATCH = 12;

/**
 * Maximum nesting depth for Nest workers. Depth 0 = Director's call,
 * depth 1 = first Nest worker, depth 2 = Nest worker's child, etc.
 * A small real bound: the shared task budget (default 64) already caps
 * total workers, and chains deeper than 10 are pathological. Depth is the
 * second rail, not decoration.
 */
export const MAX_NEST_DEPTH = 10;

/**
 * Zeus/Nest tool eligibility is a WHITELIST, not a denylist: see the
 * `zeusEligible` flag on ToolDefinition (tools/types.ts). A tool is only ever
 * granted to a worker if BOTH its profile lists it AND the tool itself opts
 * in with `zeusEligible: true`. Mutation-capable tools may opt in for explicitly
 * serialized internal profiles, but concurrent Zeus/Fleet public dispatch exposes
 * only ZEUS_READONLY_PROFILE_NAMES. Orchestration (Agent) never opts in. A new
 * tool that forgets classification remains unavailable by default. Zeus workers
 * additionally never get "Nest" because no
 * ZeusProfile lists it; Nest workers never get "Agent" or "Zeus" for the same
 * reason. Enforced in buildZeusRegistry/buildNestRegistry.
 */

export function isZeusProfileName(s: string): s is ZeusProfileName {
	return Object.prototype.hasOwnProperty.call(ZEUS_PROFILES, s);
}

export function isNestProfileName(s: string): s is NestProfileName {
	return Object.prototype.hasOwnProperty.call(NEST_PROFILES, s);
}
