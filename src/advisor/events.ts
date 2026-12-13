// Svelka Advisor — structured observability events.
//
// The advisor emits these so the TUI can show progress ("Sol advisor reviewing…")
// and so runs are auditable. Payloads carry IDs + metrics only — NEVER repo
// content, diffs, or source — so logs stay safe to keep.
//
// Emission is via an injected sink (AdvisorEventSink) rather than a hard import
// of a global bus: that keeps the advisor decoupled from any specific event
// system and trivially testable. The entrypoint wires the sink to the real bus.

import type { AdvisorCheckpointReason, AdvisorVerdictKind } from "./types.ts";

export type AdvisorEventName =
	| "advisor.checkpoint.created"
	| "advisor.review.requested"
	| "advisor.review.started"
	| "advisor.verdict.received"
	| "advisor.review.timeout"
	| "advisor.review.failed"
	| "advisor.review.skipped";

export interface AdvisorEvent {
	name: AdvisorEventName;
	taskId?: string;
	checkpointId?: string;
	reason?: AdvisorCheckpointReason;
	provider?: string;
	/** Wall time of the review, when applicable. */
	durationMs?: number;
	verdict?: AdvisorVerdictKind;
	confidence?: number;
	/** Short, non-sensitive note (e.g. "budget exhausted", "provider unavailable"). */
	note?: string;
	/** ISO timestamp. */
	at: string;
}

export type AdvisorEventSink = (event: AdvisorEvent) => void;

/** A no-op sink for tests / headless runs with no observability wired. */
export const noopEventSink: AdvisorEventSink = () => {};

/** Build an event with the timestamp filled in. */
export function advisorEvent(
	name: AdvisorEventName,
	fields: Omit<AdvisorEvent, "name" | "at"> = {},
): AdvisorEvent {
	return { name, at: new Date().toISOString(), ...fields };
}
