// act/transitions.ts — the ONE pure authority for Act lifecycle legality.
//
// Every rule about which status may follow which lives here and NOWHERE else.
// The store consults this authority; it never encodes transition rules inline.
// Pure + synchronous + dependency-free, so the full matrix is exhaustively
// unit-testable without touching disk.
//
// Guarantee: terminal means terminal. verified/failed/cancelled have NO outgoing
// edge — no path returns them to running.

import {
	type ActStatus,
	type CloseActInput,
	isTerminalStatus,
} from "./types.ts";

/** The operations that can be attempted against an Act. */
export type ActOperation =
	| "record"
	| "suspend"
	| "resume"
	| "close"
	| "cancel";

/** Result of a legality check: allowed, or rejected with a stable reason. */
export type TransitionResult =
	| { ok: true; next: ActStatus }
	| { ok: false; reason: string };

/**
 * The transition matrix, expressed as (from-status, operation) -> next-status.
 * Anything not present is illegal. `close` and `cancel` compute their next
 * status from the operation (close → outcome-derived; cancel → cancelled).
 */
function nextFor(from: ActStatus, op: ActOperation, closeTo?: ActStatus): TransitionResult {
	// Terminal states have no outgoing transitions, full stop.
	if (isTerminalStatus(from)) {
		return { ok: false, reason: `act is terminal (${from}); no ${op} allowed` };
	}

	switch (op) {
		case "record":
			// Only a running Act accepts new events. A suspended Act must resume first.
			return from === "running"
				? { ok: true, next: "running" }
				: { ok: false, reason: `cannot record on a ${from} act; resume first` };
		case "suspend":
			return from === "running"
				? { ok: true, next: "suspended" }
				: { ok: false, reason: `cannot suspend a ${from} act` };
		case "resume":
			return from === "suspended"
				? { ok: true, next: "running" }
				: { ok: false, reason: `cannot resume a ${from} act` };
		case "cancel":
			// A running or suspended Act may be cancelled.
			return { ok: true, next: "cancelled" };
		case "close":
			// close requires a target terminal status derived from the outcome.
			if (closeTo === undefined) {
				return { ok: false, reason: "close requires a resolved terminal status" };
			}
			// A running or suspended Act may be closed into verified/failed.
			return { ok: true, next: closeTo };
	}
}

/**
 * Map a close outcome to its terminal status. VERIFIED requires non-empty
 * evidence — this is enforced HERE (the single authority) so no store path can
 * mint a VERIFIED Act without evidence.
 */
export function resolveCloseTarget(
	input: CloseActInput,
): { ok: true; status: ActStatus } | { ok: false; reason: string } {
	if (input.outcome === "VERIFIED") {
		if (!input.evidence || input.evidence.length === 0) {
			return {
				ok: false,
				reason: "VERIFIED outcome requires non-empty evidence",
			};
		}
		return { ok: true, status: "verified" };
	}
	// FAILED and INCONCLUSIVE both terminate as `failed` at the lifecycle level.
	// (INCONCLUSIVE is a valid engine outcome; at the Act lifecycle it is a
	// non-success terminal. M2 may choose to keep an INCONCLUSIVE act running;
	// M1 treats an explicit close as a deliberate terminal act.)
	return { ok: true, status: input.outcome === "FAILED" ? "failed" : "failed" };
}

/**
 * The public legality check. Given the current status and an operation (plus a
 * resolved close target when op === "close"), return whether it is allowed and
 * the resulting status.
 */
export function canTransition(
	from: ActStatus,
	op: ActOperation,
	closeTo?: ActStatus,
): TransitionResult {
	return nextFor(from, op, closeTo);
}
