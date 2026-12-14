export const ONTOLOGY_CLASSES = ["project", "decision", "fact", "person", "preference", "artifact", "rule"] as const;
export const BEHAVIOR_CODES = ["verify-before-claim", "concise-response", "plain-language"] as const;
export type OntologyClass = (typeof ONTOLOGY_CLASSES)[number];
export type BehaviorCode = (typeof BEHAVIOR_CODES)[number];
export type CorrectionSource = "explicit_correction" | "verified_behavior" | "model_reported" | "one_off_request" | "adaptive_inference" | "git_history" | "historical_session" | "imported_session";
export type CorrectionScope = "project" | "personal" | "global";
export type CorrectionOutcome = "accepted" | "failed" | "rejected";
export type CandidateStatus = "candidate" | "promoted" | "rejected" | "superseded";
export type DurabilityPoint = "after_event_parent_fsync" | "after_event_append" | "after_state_temp_fsync" | "after_state_rename" | "after_parent_fsync";

/** Caller-resolvable input fault (skippable); system failures stay plain Error. */
export class CorrectionInputError extends Error { constructor(message: string) { super(message); this.name = "CorrectionInputError"; } }

export interface CorrectionEvidenceInput {
	sessionId: string; projectId?: string; source: CorrectionSource; ontology: OntologyClass;
	scope: CorrectionScope; topic: string; statement: string; verified: boolean; outcome: CorrectionOutcome;
	conflictKey?: string; polarity?: string; behaviorCode?: BehaviorCode;
}
export interface CorrectionEvidence {
	id: string; candidateKey?: string; source: CorrectionSource; ontology: OntologyClass; scope: CorrectionScope;
	verified: boolean; outcome: CorrectionOutcome; observedAt: number;
	/** Private scopes only. */
	topic?: string; sessionId?: string; projectId?: string; statement?: string; conflictKey?: string; polarity?: string;
	/** Global scope only: allowlisted code and store-keyed digests. */
	behaviorCode?: BehaviorCode; sessionDigest?: string; projectDigest?: string;
}
export interface CorrectionCandidate {
	id: string; ontology: OntologyClass; scope: CorrectionScope; status: CandidateStatus; confidence: number;
	evidenceIds: string[]; sessionIds: string[]; projectIds: string[]; createdAt: number; updatedAt: number;
	projectId?: string; topic?: string; statement?: string; conflictKey?: string; polarity?: string;
	behaviorCode?: BehaviorCode; supersededBy?: string; rejectionReason?: string;
	/** Independent sessions observed since the latest supersession epoch. */
	reactivationSessionIds?: string[];
	/** Unified learning metadata; optional for backwards-compatible v3 state. */
	lastObservedAt?: number; reinforcementCount?: number; contradictionCount?: number;
}
export interface StyleAtom { id: string; scope: "project" | "personal"; projectId?: string; topic: string; statement: string; evidenceIds: string[] }
export interface OutcomeAggregate {
	behaviorCode: BehaviorCode; acceptedCount: number; failedCount: number; rejectedCount: number;
	distinctProjectCount: number; distinctSessionCount: number;
}
export interface EvidenceEvent { kind: "evidence"; evidence: CorrectionEvidence }
export interface RollbackEvent { kind: "rollback"; candidateId: string; reason: string; observedAt: number }
export type CorrectionEvent = EvidenceEvent | RollbackEvent;
export interface EvidenceIndexEntry { candidateId: string | null; evidence: CorrectionEvidence }
export interface CorrectionState {
	version: 3; lastEventOffset: number; eventCount: number; lastEventHash: string;
	stateHash: string;
	candidates: CorrectionCandidate[]; candidateIndex: Record<string, number>;
	evidenceIndex: Record<string, EvidenceIndexEntry>; aggregates: OutcomeAggregate[];
}
export interface ProjectAttestation { readonly digest: string; readonly head: string }
export interface SessionAttestation { readonly digest: string }
export interface CorrectionStoreOptions {
	home?: string; failureInjector?: (point: DurabilityPoint) => void; onDurabilityPoint?: (point: DurabilityPoint) => void;
}
export interface CorrectionCompilerOptions extends CorrectionStoreOptions {
	now?: () => number; projectAttestation?: ProjectAttestation; sessionAttestation?: SessionAttestation;
}
export interface ObserveResult {
	evidence: CorrectionEvidence;
	candidate?: CorrectionCandidate;
	evidenceCreated: boolean;
	candidateStatusChanged: boolean;
}
export interface RenderCorrectionPromptOptions extends CorrectionStoreOptions {
	projectId?: string; query?: string; explicit?: string[]; repoRules?: string[]; limit?: number; now?: () => number;
}
