// Svelka Advisor — domain types.
//
// The Advisor is an INDEPENDENT REASONING SUPERVISOR, not another coding agent.
// It observes a worker's implementation state at a checkpoint, reasons about it
// (optionally pulling its own read-only evidence), and returns a structured
// verdict. It NEVER edits, executes, commits, or completes tasks.
//
// These types are transport-independent: the same checkpoint/verdict shapes flow
// through the manual provider today and a ChatGPT/browser provider later, with no
// change to the core. Persistence uses the existing atomic-write pattern
// (see src/session/jsonl-store.ts); locking uses src/utils/dir-lock.ts.

/** Why a checkpoint was raised. Drives which config gate applies + budget rules. */
export type AdvisorCheckpointReason =
	| "plan_review"
	| "failure"
	| "architectural_decision"
	| "final_audit"
	| "manual";

/** The four possible verdicts. Handling is deterministic (see checkpoint-runner). */
export type AdvisorVerdictKind =
	| "CONTINUE"
	| "REVISE"
	| "BLOCK"
	| "NEEDS_CONTEXT";

/** Severity of an individual finding. */
export type AdvisorFindingSeverity = "info" | "warning" | "critical";

/**
 * A stable, structured snapshot of worker state handed to the advisor.
 * SOURCE OF TRUTH for a review — the advisor must not trust chat memory over this.
 * Big evidence (full diff, source, logs) is NOT inlined here; the advisor pulls it
 * on demand through the read-only context/MCP surface (see context.ts).
 */
export interface AdvisorCheckpoint {
	/** Opaque unique id (crypto.randomUUID). */
	id: string;
	/** Task this checkpoint belongs to (worker session/task id). */
	taskId: string;
	/** ISO-8601 creation time. */
	createdAt: string;
	/** One-line description of what the worker is trying to achieve. */
	goal: string;
	/** Why the review was raised. */
	reason: AdvisorCheckpointReason;
	/** Worker's own short account of what it did (advisor must NOT trust blindly). */
	workerSummary?: string;
	/** Worker's plan text, when reason === "plan_review". */
	workerPlan?: string;
	/** Repo-relative paths the worker changed. Pointer only — content pulled on demand. */
	changedFiles?: string[];
	/** Test outcome summary, if the worker ran tests. */
	tests?: {
		passed?: number;
		failed?: number;
		summary?: string;
	};
	/** Free-form extra context. Never a dumping ground for full source/diff. */
	metadata?: Record<string, unknown>;
}

/** A single point the advisor wants the worker/human to notice. */
export interface AdvisorFinding {
	severity: AdvisorFindingSeverity;
	title: string;
	/** What in the evidence supports this finding (path:line, test name, etc.). */
	evidence?: string;
	/** Concrete suggested change. */
	recommendation?: string;
}

/** The advisor's independent judgement for one checkpoint. */
export interface AdvisorVerdict {
	/** Must match an existing checkpoint id (stale/unknown ids are rejected). */
	checkpointId: string;
	verdict: AdvisorVerdictKind;
	/** 0..1 self-reported confidence. Clamped on ingest. */
	confidence: number;
	/** Concise rationale. */
	summary: string;
	findings: AdvisorFinding[];
	/** Optional single next action for the worker. */
	recommendedNextAction?: string;
	/** ISO-8601 time the verdict was recorded by Svelka. */
	createdAt: string;
	/** Which provider produced it ("manual", "chatgpt-browser", ...). Observability. */
	provider?: string;
}

/** Options for requesting a review through an AdvisorProvider. */
export interface AdvisorRequestOptions {
	/** Hard cap for the whole review. Timeout → runner applies failureMode. */
	timeoutMs?: number;
	/** Cooperative cancellation (worker cancel / Svelka shutdown). */
	signal?: AbortSignal;
}

/** Valid values, exported for schema validation + tests. */
export const ADVISOR_VERDICT_KINDS: readonly AdvisorVerdictKind[] = [
	"CONTINUE",
	"REVISE",
	"BLOCK",
	"NEEDS_CONTEXT",
] as const;
export const ADVISOR_FINDING_SEVERITIES: readonly AdvisorFindingSeverity[] = [
	"info",
	"warning",
	"critical",
] as const;
