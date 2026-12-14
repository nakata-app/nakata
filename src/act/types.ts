// act/types.ts — the Durable Execution Unit ("Act"), M1 minimal model.
//
// An Act is a durable, first-class, identified unit of agent work with an
// explicit runtime-owned lifecycle. M1 introduces the primitive as a DARK
// subsystem: nothing in engine.ts / query.ts / Auto Mode / lifecycle / TUI is
// wired to it. It exists to be persisted, reopened, and transitioned under a
// runtime-enforced legality matrix, so later milestones (M2+) can make the
// execution loop consult an Act instead of re-deriving state from a transient
// message array.
//
// SCOPE (M1 only): identity, lifecycle status, cursor, task input, outcome,
// evidence, timestamps. Deliberately EXCLUDED (v1/v2, not M1): effect keys /
// idempotency, capabilities/authority, leases/ownership, child Acts / DAG,
// schedulers, distributed execution.

/** Reuse the engine's outcome vocabulary so M2 wiring is a field copy, not a
 *  translation. Kept as a local literal union to avoid importing the evolution
 *  subsystem into the (otherwise dependency-free) Act core. */
export type ActOutcome = "VERIFIED" | "FAILED" | "INCONCLUSIVE";

/**
 * Lifecycle status, runtime-owned.
 *   running    — open and advancing (record() allowed).
 *   suspended  — durably parked (e.g. awaiting a decision); resume() returns it
 *                to running. The process may exit while suspended.
 *   verified   — terminal success. Requires non-empty evidence.
 *   failed     — terminal failure.
 *   cancelled  — terminal, deliberately stopped.
 * Terminal means terminal: verified/failed/cancelled never return to running.
 */
export type ActStatus =
	| "running"
	| "suspended"
	| "verified"
	| "failed"
	| "cancelled";

export const ACT_TERMINAL_STATUSES: readonly ActStatus[] = [
	"verified",
	"failed",
	"cancelled",
];

export function isTerminalStatus(status: ActStatus): boolean {
	return ACT_TERMINAL_STATUSES.includes(status);
}

/** Persistence format version, so a future field change can be detected. */
export const ACT_VERSION = 1 as const;

/**
 * The materialized Act snapshot — the current durable state, rebuilt from (and
 * kept consistent with) the append-only event log.
 */
/** Declarative execution environment contract.
 *
 * This is intentionally a small pure description, not another persistence/log
 * layer. It captures the execution context that must remain stable across
 * Attempts and recovery: where to work, which model to use, which tools/network
 * are permitted, and how completion/recovery are governed.
 */
export interface ExecutionSpec {
	goal: string;
	workspace: {
		cwd: string;
		repo?: string;
		branch?: string;
	};
	model: {
		provider: string;
		model: string;
	};
	tools: {
		mcp?: readonly string[];
		allow?: readonly string[];
	};
	network?: {
		egress?: readonly string[];
	};
	verification?: {
		requireEvidence?: boolean;
	};
	recovery?: {
		resumable?: boolean;
	};
}

export interface Act {
	version: typeof ACT_VERSION;
	/** Stable identity; survives process, model, and provider replacement. */
	id: string;
	/** The session this Act belongs to (existing SessionHandle.id). */
	sessionId: string;
	/** Causal parent Act id. null for a root Act. Children are v2, not M1. */
	parent: string | null;
	status: ActStatus;
	/**
	 * Monotonic replay position: the number of committed events. Equals the seq
	 * of the last event. A reopened Act resumes from this cursor.
	 */
	cursor: number;
	/** The task this Act works toward. */
	inputs: { goal: string };
	/** Runtime-owned; null until a terminal close writes it. */
	outcome: ActOutcome | null;
	/** Evidence refs backing the outcome. VERIFIED requires this to be non-empty. */
	evidence: string[];
	createdAt: number;
	updatedAt: number;
	/** Epoch ms when the Act reached a terminal status; null while non-terminal. */
	terminalAt: number | null;
}

/** Event kinds recorded to the append-only log. */
export type ActEventType =
	| "open"
	| "record"
	| "suspend"
	| "resume"
	| "close"
	| "cancel";

/**
 * One durable event in an Act's append-only log. `seq` is 1-based and strictly
 * increasing; the materialized snapshot's cursor tracks the last seq.
 */
export interface ActEvent {
	actId: string;
	/** 1-based, strictly increasing, gap-free. */
	seq: number;
	type: ActEventType;
	at: number;
	/** Event-specific payload (goal on open, chunk on record, outcome on close). */
	payload?: unknown;
}

/** Input to open a new Act. */
export interface OpenActInput {
	sessionId: string;
	goal: string;
	parent?: string | null;
	/** Optional explicit id (tests/determinism); defaults to a generated ULID-ish id. */
	id?: string;
}

/** Input to close an Act into a terminal outcome. */
export interface CloseActInput {
	outcome: ActOutcome;
	/** Required non-empty when outcome === "VERIFIED". */
	evidence?: string[];
}
