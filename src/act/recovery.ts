// act/recovery.ts — Engine/Harness Runtime Kernel V1, M3: crash recovery and
// resume reconstruction from the durable Act.
//
// The authoritative execution truth lives in the Act log (ActStore). Recovery
// reopens an Act by id (replaying its append-only log — crash-safe, log wins)
// and reconstructs a bounded ExecutionWorkPacket: exactly the committed,
// observable state a replacement Attempt needs to continue. It carries NO hidden
// chain-of-thought and NO provider-specific state — a different model can resume
// from this packet.
//
// This module is the RUNTIME seam the resume UX (TUI /resume, headless
// --resume/--continue) consumes to reconstruct the same logical Execution
// instead of relying solely on the transcript. It is pure over the store (only
// reads); it never mutates the Act.

import { ActStore, ActStoreError } from "./store.ts";
import { isTerminalStatus, type Act, type ActStatus } from "./types.ts";

/** How an Execution may be resumed after a process restart / crash. */
export type Resumability =
	| "resumable" // running or suspended: a fresh Attempt may continue it
	| "terminal" // verified/failed/cancelled: DO NOT rerun
	| "unknown"; // no durable Act / unreadable: caller falls back to transcript

/**
 * A bounded, model-agnostic packet reconstructed from committed Execution state.
 * Handed to a replacement Attempt only when no unresolved external tool operation
 * needs reconciliation. Deliberately small: identity, objective, lifecycle,
 * version, evidence, terminal outcome, and safe tool-operation snapshots. Relevant
 * transcript/session context is added by the caller, NOT by this packet.
 */
export interface RecoveredToolOperation {
	id: string;
	toolCallId: string;
	toolName: string;
	status: "running" | "completed" | "failed" | "canceling" | "canceled";
	version: number;
	createdAt: number;
	startedAt?: number;
	finishedAt?: number;
	resultIsError?: boolean;
}

export interface ExecutionWorkPacket {
	/** Durable Execution identity = Act.id. Survives process/model/provider. */
	executionId: string;
	/** Session linkage for user-visible resume. */
	sessionId: string;
	/** The objective the Execution works toward (Act.inputs.goal). */
	objective: string;
	/** Committed lifecycle status. */
	status: ActStatus;
	/** Committed version/generation (Act.cursor) — the base for a new Attempt's CAS. */
	version: number;
	/** Honest evidence refs committed so far (backs a terminal verified outcome). */
	evidence: string[];
	/** Terminal diagnostic outcome, or null while nonterminal. */
	outcome: Act["outcome"];
	/** Latest durable tool-operation snapshots observed in the Act log. */
	operations: RecoveredToolOperation[];
	/** Whether/how this Execution may be resumed. */
	resumability: Resumability;
	createdAt: number;
	updatedAt: number;
}

/** Build a work packet from a materialized Act snapshot. Pure. */
export function workPacketFromAct(act: Act, operations: RecoveredToolOperation[] = []): ExecutionWorkPacket {
	const resumability: Resumability = isTerminalStatus(act.status)
		? "terminal"
		: "resumable"; // running | suspended
	return {
		executionId: act.id,
		sessionId: act.sessionId,
		objective: act.inputs.goal,
		status: act.status,
		version: act.cursor,
		evidence: [...act.evidence],
		outcome: act.outcome,
		operations: operations.map((operation) => ({ ...operation })),
		resumability,
		createdAt: act.createdAt,
		updatedAt: act.updatedAt,
	};
}

/**
 * Recover an Execution by id from durable storage. Reopens the Act (replaying
 * its log, which heals a crash between append and snapshot), then reconstructs
 * a work packet. Returns null with resumability "unknown" semantics when there
 * is no durable Act (legacy session) or the log is unreadable — the caller then
 * falls back to transcript-based resume.
 */
export function recoverExecution(
	store: ActStore,
	executionId: string,
): ExecutionWorkPacket | null {
	if (!store.exists(executionId)) return null;
	try {
		const act = store.reopen(executionId);
		return workPacketFromAct(act, recoverToolOperations(store, executionId));
	} catch (error) {
		// Corrupt/unreadable log: do NOT fabricate execution state. Signal unknown
		// so the caller can fall back rather than guess. (ActStoreError only.)
		if (error instanceof ActStoreError) return null;
		throw error;
	}
}

/**
 * Recover the latest Execution for a session (the resume-UX entry point: "pick
 * up where I left off"). Uses the store's deterministic latestForSession.
 * Returns null when the session predates Act or has no readable Act.
 */
export function recoverLatestForSession(
	store: ActStore,
	sessionId: string,
): ExecutionWorkPacket | null {
	const act = store.latestForSession(sessionId);
	return act ? workPacketFromAct(act, recoverToolOperations(store, act.id)) : null;
}

const OPERATION_EVENT = "tool_operation";

function recoverToolOperations(store: ActStore, executionId: string): RecoveredToolOperation[] {
	const latest = new Map<string, RecoveredToolOperation>();
	for (const event of store.events(executionId)) {
		if (event.type !== "record" || !event.payload || typeof event.payload !== "object") continue;
		const payload = event.payload as Record<string, unknown>;
		if (payload.type !== OPERATION_EVENT || !payload.operation || typeof payload.operation !== "object") continue;
		const raw = payload.operation as Record<string, unknown>;
		if (
			typeof raw.id !== "string" ||
			typeof raw.toolCallId !== "string" ||
			typeof raw.toolName !== "string" ||
			typeof raw.status !== "string" ||
			typeof raw.version !== "number" ||
			typeof raw.createdAt !== "number"
		) continue;
		if (!["running", "completed", "failed", "canceling", "canceled"].includes(raw.status)) continue;
		latest.set(raw.id, {
			id: raw.id,
			toolCallId: raw.toolCallId,
			toolName: raw.toolName,
			status: raw.status as RecoveredToolOperation["status"],
			version: raw.version,
			createdAt: raw.createdAt,
			...(typeof raw.startedAt === "number" ? { startedAt: raw.startedAt } : {}),
			...(typeof raw.finishedAt === "number" ? { finishedAt: raw.finishedAt } : {}),
			...(typeof raw.resultIsError === "boolean" ? { resultIsError: raw.resultIsError } : {}),
		});
	}
	return [...latest.values()].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

/**
 * Should the runtime rerun / continue this recovered Execution?
 *   - terminal  -> false (COMPLETED restart does not rerun; failed/cancelled done)
 *   - resumable -> true  (nonterminal survives restart; schedule a fresh Attempt)
 *   - null/unknown -> false here; the caller decides via transcript fallback.
 * Pure predicate so both TUI and headless share identical resume semantics.
 */
export function shouldContinue(packet: ExecutionWorkPacket | null): boolean {
	if (packet === null || packet.resumability !== "resumable") return false;
	// A crash after dispatch but before confirmation makes the remote outcome
	// ambiguous. Do not blindly replay the whole Execution; reconcile first.
	return packet.operations.every((operation) =>
		operation.status === "completed" ||
		operation.status === "failed" ||
		operation.status === "canceled",
	);
}
