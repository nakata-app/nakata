// Instruction Compiler — core types.
//
// Sits between raw natural-language user input and the coding agent:
//   RAW INPUT → interpret (semantic delta) → reduce (task state) → compile → agent
//
// The task state is the source of truth; the compiled prompt is derived and
// ephemeral (spec §42). Raw user input is always preserved verbatim (§1) and
// every meaningful state entry carries provenance (§21) so an explicit user
// instruction is never confused with a model guess.

/** Where a piece of state came from. Explicit user words outrank inferences. */
export type Provenance = "user" | "inference" | "repository" | "system";

/** How long a constraint/preference lives. `task` dies with the task; `session`
 *  spans the session; `persistent` survives until explicitly changed (§6, §31). */
export type Persistence = "temporary" | "task" | "session" | "persistent";

/** Fact/assumption separation (§22): explicit facts must not be promoted from
 *  inferences, and inferences must not harden into truth. */
export type Epistemics = "fact" | "inference" | "assumption" | "unknown";

/** A provenance-tagged value. Explicit user instructions get confidence 1 and
 *  source "user"; inferred entries get < 1 and source "inference" (§21). */
export interface Tagged<T = string> {
	id: string;
	value: T;
	source: Provenance;
	/** Id of the raw user message that produced this, when source === "user". */
	sourceMessageId?: string;
	createdAt: string;
	/** Monotonic version at which this entry became active (§38). */
	sinceVersion: number;
	confidence: number;
	persistence?: Persistence;
	/** Set when an entry is superseded rather than deleted (§64, monotonic). */
	supersededBy?: string;
	epistemics?: Epistemics;
}

/** Iteration classification for a single user message (§5). Multiple may apply.
 *  Never shown to the user unless debug mode asks (§29). */
export type IterationType =
	| "NEW_TASK"
	| "CONTINUE"
	| "REFINE"
	| "CORRECT"
	| "REVERT"
	| "PARTIAL_REVERT"
	| "RETRY"
	| "ALTERNATIVE_APPROACH"
	| "ADD_CONSTRAINT"
	| "REMOVE_CONSTRAINT"
	| "CHANGE_GOAL"
	| "EXPAND_SCOPE"
	| "REDUCE_SCOPE"
	| "ASK_EXPLANATION"
	| "VERIFY"
	| "INSPECT_ONLY"
	| "IMPLEMENT"
	| "STOP"
	| "UNKNOWN";

/** Outcome of one implementation attempt (§13). */
export type AttemptResult =
	| "SUCCESS"
	| "PARTIAL_SUCCESS"
	| "FAILED"
	| "REVERTED"
	| "SUPERSEDED"
	| "UNVERIFIED"
	| "BLOCKED";

export type TaskStatus =
	| "active"
	| "blocked"
	| "awaiting_user"
	| "succeeded"
	| "abandoned";

/** Authority granted by the current user turn. Historical task state never grants it.
 *  NONE covers conversational/social/question/cancel turns (no stale task resume);
 *  TASK and CONTINUE authorize the planner and autonomous tools. */
export type ExecutionAuthority = "NONE" | "TASK" | "CONTINUE";
export type UserTurnKind = "SOCIAL" | "CONVERSATION" | "QUESTION" | "TASK" | "CONTINUE" | "CORRECTION" | "CANCEL" | "CONTROL";

export interface UserTurnAuthority {
	kind: UserTurnKind;
	authority: ExecutionAuthority;
	authorizedTaskId?: string;
	resumedTaskId?: string;
	reason: string;
}

/** A recorded implementation attempt with enough repo metadata to reason about
 *  and safely partially revert it later (§11, §40, §41). */
export interface Attempt {
	attemptId: string;
	stateVersion: number;
	goal: string;
	approach: string;
	filesChanged: string[];
	result: AttemptResult;
	verification?: VerificationState;
	reverted?: boolean;
	/** git HEAD before the run + a compact patch ref, for targeted revert. */
	baseRef?: string;
	patchRef?: string;
	createdAt: string;
}

/** Verification is first-class, tracked separately from "code changed" (§17). */
export interface VerificationState {
	build?: "passed" | "failed" | "not_run";
	unitTests?: "passed" | "failed" | "not_run";
	integrationTests?: "passed" | "failed" | "not_run";
	lint?: "passed" | "failed" | "not_run";
	manualReproduction?: "verified" | "not_verified";
	userConfirmation?: boolean;
}

/** A detected conflict between two instructions, represented rather than
 *  silently dropped (§24). */
export interface Conflict {
	id: string;
	between: [string, string];
	description: string;
	resolvedBy?: "user_override" | "unresolved";
}

/** The authoritative structured task state (§2). Kept compact: empty arrays are
 *  omitted at serialization time by the store, not carried as ceremony (§2). */
export interface TaskState {
	taskId: string;
	version: number;
	previousVersion?: number;
	status: TaskStatus;
	goalPrimary: string;
	goalSecondary: string[];
	/** Constraints that survive iterations by persistence (§6). */
	constraints: Tagged[];
	preferences: Tagged[];
	explicitNonGoals: Tagged[];
	/** Behavior the user confirmed correct; must not be broken (§14). */
	protectedBehavior: Tagged[];
	acceptanceCriteria: Tagged[];
	/** Scope guard against drift (§25). */
	scope?: { inScope: string[]; outOfScope: string[] };
	facts: Tagged[];
	assumptions: Tagged[];
	uncertainties: Tagged[];
	conflicts: Conflict[];
	attempts: Attempt[];
	/** Concise semantic memory of what did not work (§12). */
	failedApproaches: Tagged[];
	filesTouched: string[];
	verification: VerificationState;
	createdAt: string;
	updatedAt: string;
}

/** Reference to a prior attempt/behavior resolved from a conversational
 *  coreference like "onu geri al" / "önceki daha iyiydi" (§4, §47). */
export interface ResolvedReference {
	type: "previous_attempt" | "protected_behavior" | "constraint" | "last_change";
	resolvedId?: string;
	confidence: number;
}

/** The interpreter emits CHANGES to state, never a regenerated whole state
 *  (§63) — this is what dramatically reduces accidental forgetting. */
export interface SemanticDelta {
	iterationTypes: IterationType[];
	/** New primary goal, only on a genuine goal change (§3, §32). */
	goalUpdate?: string;
	addConstraints: { text: string; persistence: Persistence; confidence: number }[];
	/** Constraint texts (or ids) the user explicitly lifted/overrode (§7). */
	removeConstraints: string[];
	addPreferences: { text: string; persistence: Persistence; confidence: number }[];
	addNonGoals: string[];
	/** Behavior the user just confirmed as correct → protect it (§14). */
	preserve: string[];
	/** What to revert, resolved against attempts/diff — not a blind reset (§15). */
	revertTarget?: ResolvedReference;
	/** The compact current instruction for this turn (§19). */
	currentInstruction: string;
	scopeInScope?: string[];
	scopeOutOfScope?: string[];
	references: ResolvedReference[];
	uncertainties: string[];
	/** Interpreter's confidence in the whole reading; low → prefer fallback (§51). */
	confidence: number;
}
