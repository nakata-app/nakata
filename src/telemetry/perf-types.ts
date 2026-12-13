// Shared types for the per-run performance trace. Kept in a separate clean file
// so both the collector and its tests import them without pulling in engine
// types (engine.ts is not dirty, but decoupling keeps the collector testable in
// isolation with plain event literals).

/** Minimal structural shape of the AgentEvent fields the trace reads. The real
 *  engine AgentEvent is a superset; we only depend on these members so the
 *  collector needs no import from the (clean) engine and stays unit-testable. */
export interface PerfEventLike {
	type: string;
	/** Text/thinking delta payload; used only to detect the first content-bearing
	 *  event of a turn (TTFT). The trace never inspects its value. */
	content?: string;
	startedAt?: number;
	toolCall?: { id?: string; name: string; input?: unknown };
	toolResult?: { toolCallId: string; content: string; isError?: boolean };
	usage?: { input: number; output: number };
	contextTokens?: number;
}

/** One wall-clock phase bucket, ranked by contribution in the report. */
export interface PerfPhase {
	name: string;
	ms: number;
	pct: number;
}

/** The full derived summary. All *Ms are milliseconds; -1 means not observed. */
export interface PerfReport {
	totalMs: number;

	// Wall-clock attribution.
	providerMs: number;
	toolMs: number;
	verifyMs: number;
	otherMs: number;

	// Milestone timings (ms from run start).
	timeToFirstToolMs: number;
	timeToFirstEditMs: number;
	functionalCompletionMs: number;
	verificationCompletionMs: number;
	finalCompletionMs: number;
	functionalToFinalMs: number;

	// Round-trip / tool counters.
	roundTrips: number;
	toolCalls: number;
	toolBatches: number;
	parallelBatches: number;
	filesRead: number;
	duplicateReads: number;
	searchCalls: number;
	edits: number;
	verifyCalls: number;
	cacheHits: number;

	// Context growth.
	initialContext: number;
	peakContext: number;
	lastContext: number;
}
