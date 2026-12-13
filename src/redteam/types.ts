// redteam core types. No exploit payloads: the core moves only
// fixtures (code under review), static hits, evidence and findings.

export type Confidence = "high" | "medium" | "low";
export type Severity = "critical" | "high" | "medium" | "low" | "informational";

export type EngineState =
	| "PENDING"
	| "RUNNING"
	| "COLLECTING"
	| "NORMALIZING"
	| "VERIFYING"
	| "DONE"
	| "FAILED"
	| "TIMED_OUT";

export interface FixtureTarget {
	kind: "file" | "snippet";
	/** file path (kind=file) or label (kind=snippet). */
	ref: string;
	content: string;
}

export interface RawHit {
	ruleId: string;
	title: string;
	summary: string;
	path: string;
	startLine: number;
	endLine?: number;
	evidence: string;
	remediation: string;
	severity: Severity;
	confidence: Confidence;
	/** CWE id for reportable, externally comparable findings. */
	cwe?: string;
}

export interface NormalizedFinding extends RawHit {
	findingId: string;
	fingerprint: string;
	pluginId: string;
	/** Every plugin that reported this fingerprint. */
	sources: string[];
	confirmed: boolean;
	confirmedBy: string[];
}

/** One step of a multi-step attack path, tied to a concrete finding. */
export interface FindingChainStep {
	ruleId: string;
	findingId: string;
	/** Role in the chain, e.g. "upload", "execute", "auth-bypass", "access". */
	role: string;
}

/**
 * A multi-step attack chain surfaced over a run's confirmed findings. A chain
 * groups individually-confirmed findings whose rule ids together match a known
 * attack path (e.g. upload -> render-rce). It is co-occurrence over confirmed
 * findings, NOT a mechanical proof that one step enabled the next; it surfaces
 * plausible chains for an analyst and never invents a step that was not
 * independently confirmed.
 */
export interface FindingChain {
	chainId: string;
	name: string;
	/** Highest-impact CWE for the chain, if the template carries one. */
	cwe?: string;
	severity: Severity;
	steps: FindingChainStep[];
}

export interface ResourceLimits {
	maxCasesPerRun: number;
	perCaseTimeoutMs: number;
	maxFindings: number;
	maxFixtureBytes: number;
}

export const DEFAULT_LIMITS: ResourceLimits = {
	maxCasesPerRun: 50,
	perCaseTimeoutMs: 5_000,
	maxFindings: 200,
	maxFixtureBytes: 256_000,
};

export interface AuditEvent {
	at: string;
	runId: string;
	actor: string;
	event: string;
	detail?: Record<string, unknown>;
}
