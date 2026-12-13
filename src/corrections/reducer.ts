import { CorrectionInputError, type CorrectionCandidate, type CorrectionEvent, type CorrectionEvidence, type CorrectionState, type OutcomeAggregate } from "./types.ts";
import { createHash } from "node:crypto";
export const GENESIS_EVENT_HASH = "0".repeat(64);
const INFERRED_SOURCES = new Set(["adaptive_inference", "git_history", "historical_session", "imported_session"]);
export function emptyCorrectionState(): CorrectionState {
	const state: CorrectionState = { version: 3, lastEventOffset: 0, eventCount: 0, lastEventHash: GENESIS_EVENT_HASH, stateHash: "", candidates: [], candidateIndex: {}, evidenceIndex: {}, aggregates: [] };
	return sealCorrectionState(state);
}
export function correctionStateHash(state: CorrectionState): string {
	return createHash("sha256").update(JSON.stringify({ version: state.version, lastEventOffset: state.lastEventOffset, eventCount: state.eventCount, lastEventHash: state.lastEventHash, candidates: state.candidates, candidateIndex: state.candidateIndex, evidenceIndex: state.evidenceIndex, aggregates: state.aggregates })).digest("hex");
}
export function sealCorrectionState(state: CorrectionState): CorrectionState { state.stateHash = correctionStateHash(state); return state; }
function localEligible(e: CorrectionEvidence): boolean { return e.scope !== "global" && e.source !== "one_off_request" && Boolean(e.candidateKey) && ((e.verified && e.outcome === "accepted") || INFERRED_SOURCES.has(e.source)); }
function aggregateFor(state: CorrectionState, e: CorrectionEvidence): OutcomeAggregate {
	let aggregate = state.aggregates.find((item) => item.behaviorCode === e.behaviorCode);
	if (!aggregate) { aggregate = { behaviorCode: e.behaviorCode!, acceptedCount: 0, failedCount: 0, rejectedCount: 0, distinctProjectCount: 0, distinctSessionCount: 0 }; state.aggregates.push(aggregate); }
	return aggregate;
}
function sameConflict(a: CorrectionCandidate, b: CorrectionCandidate): boolean { return Boolean(a.conflictKey && b.conflictKey && a.polarity && b.polarity) && a.conflictKey === b.conflictKey && a.polarity !== b.polarity && a.ontology === b.ontology && a.scope === b.scope && a.projectId === b.projectId; }
function evidenceForCandidate(state: CorrectionState, candidate: CorrectionCandidate, current: CorrectionEvidence): CorrectionEvidence[] {
	return candidate.evidenceIds
		.map((id) => id === current.id ? current : state.evidenceIndex[id]?.evidence)
		.filter((item): item is CorrectionEvidence => Boolean(item));
}
function verifiedBehaviorSessionCount(state: CorrectionState, candidate: CorrectionCandidate, current: CorrectionEvidence): number {
	const sessions = new Set<string>();
	for (const evidence of evidenceForCandidate(state, candidate, current)) {
		if (evidence.source === "verified_behavior" && evidence.verified && evidence.outcome === "accepted" && evidence.sessionId) sessions.add(evidence.sessionId);
	}
	return sessions.size;
}
function acceptedSupportSessionCount(state: CorrectionState, candidate: CorrectionCandidate, current: CorrectionEvidence): number {
	const sessions = new Set<string>();
	for (const evidence of evidenceForCandidate(state, candidate, current)) {
		if (evidence.outcome === "accepted" && evidence.sessionId) sessions.add(evidence.sessionId);
	}
	return sessions.size;
}
function applyGlobal(state: CorrectionState, e: CorrectionEvidence): CorrectionCandidate {
	const key = e.candidateKey!; let candidate = state.candidates[state.candidateIndex[key] ?? -1];
	if (!candidate) { candidate = { id: key, ontology: e.ontology, scope: "global", behaviorCode: e.behaviorCode, status: "candidate", confidence: 0, evidenceIds: [], sessionIds: [], projectIds: [], createdAt: e.observedAt, updatedAt: e.observedAt }; state.candidateIndex[key] = state.candidates.length; state.candidates.push(candidate); }
	candidate.evidenceIds.push(e.id); candidate.updatedAt = e.observedAt; candidate.lastObservedAt = e.observedAt;
	const aggregate = aggregateFor(state, e); if (e.source === "model_reported" || INFERRED_SOURCES.has(e.source) || !e.verified || e.source === "one_off_request") return candidate;
	if (e.outcome === "accepted") { aggregate.acceptedCount++; if (e.projectDigest && !candidate.projectIds.includes(e.projectDigest)) candidate.projectIds.push(e.projectDigest); if (e.sessionDigest && !candidate.sessionIds.includes(e.sessionDigest)) candidate.sessionIds.push(e.sessionDigest); }
	else if (e.outcome === "failed") aggregate.failedCount++; else aggregate.rejectedCount++;
	aggregate.distinctProjectCount = candidate.projectIds.length; aggregate.distinctSessionCount = candidate.sessionIds.length;
	if (candidate.status !== "rejected") { candidate.status = candidate.projectIds.length >= 3 && candidate.sessionIds.length >= 3 ? "promoted" : "candidate"; candidate.confidence = Math.min(0.99, Math.min(candidate.projectIds.length, candidate.sessionIds.length) / 3); }
	return candidate;
}
function applyLocal(state: CorrectionState, e: CorrectionEvidence): CorrectionCandidate | undefined {
	if (!localEligible(e)) return undefined; const key = e.candidateKey!; let candidate = state.candidates[state.candidateIndex[key] ?? -1];
	if (!candidate) { candidate = { id: key, ontology: e.ontology, scope: e.scope, ...(e.projectId ? { projectId: e.projectId } : {}), topic: e.topic, statement: e.statement, ...(e.conflictKey ? { conflictKey: e.conflictKey, polarity: e.polarity } : {}), status: "candidate", confidence: 0, evidenceIds: [], sessionIds: [], projectIds: [], createdAt: e.observedAt, updatedAt: e.observedAt, lastObservedAt: e.observedAt, reinforcementCount: 0, contradictionCount: 0 }; state.candidateIndex[key] = state.candidates.length; state.candidates.push(candidate); }
	else if (e.conflictKey) {
		if (candidate.conflictKey && (candidate.conflictKey !== e.conflictKey || candidate.polarity !== e.polarity)) throw new CorrectionInputError("correction evidence conflict metadata mismatch");
		if (!candidate.conflictKey) { candidate.conflictKey = e.conflictKey; candidate.polarity = e.polarity; }
	}
	candidate.evidenceIds.push(e.id); if (e.sessionId && !candidate.sessionIds.includes(e.sessionId)) candidate.sessionIds.push(e.sessionId); if (e.projectId && !candidate.projectIds.includes(e.projectId)) candidate.projectIds.push(e.projectId); candidate.updatedAt = e.observedAt; candidate.lastObservedAt = e.observedAt;
	if (e.outcome === "accepted") candidate.reinforcementCount = (candidate.reinforcementCount ?? 0) + 1; else candidate.contradictionCount = (candidate.contradictionCount ?? 0) + 1;
	if (e.source === "explicit_correction") { candidate.status = "promoted"; candidate.confidence = 1; delete candidate.supersededBy; delete candidate.rejectionReason; delete candidate.reactivationSessionIds; }
	else if (e.source === "model_reported" || INFERRED_SOURCES.has(e.source)) { if (candidate.status === "candidate") { const supportingSessions = acceptedSupportSessionCount(state, candidate, e); candidate.confidence = Math.min(0.95, Math.max(0.15, supportingSessions / 4 + (candidate.reinforcementCount ?? 0) / 12 - (candidate.contradictionCount ?? 0) / 8)); } }
	else if (candidate.status === "superseded") { candidate.reactivationSessionIds ??= []; if (e.sessionId && !candidate.reactivationSessionIds.includes(e.sessionId)) candidate.reactivationSessionIds.push(e.sessionId); candidate.confidence = Math.min(0.99, candidate.reactivationSessionIds.length / 2); if (candidate.reactivationSessionIds.length >= 2) { candidate.status = "promoted"; delete candidate.supersededBy; delete candidate.reactivationSessionIds; } }
	else if (candidate.status === "candidate") { const verifiedSessions = verifiedBehaviorSessionCount(state, candidate, e); candidate.status = verifiedSessions >= 2 ? "promoted" : "candidate"; candidate.confidence = Math.min(0.99, verifiedSessions / 2); }
	if (candidate.status === "promoted" && candidate.conflictKey) for (const other of state.candidates) { if (other.id !== candidate.id && other.status === "promoted" && sameConflict(other, candidate)) { other.status = "superseded"; other.supersededBy = candidate.id; other.reactivationSessionIds = []; other.updatedAt = e.observedAt; } }
	return candidate;
}
function applyEvidence(state: CorrectionState, e: CorrectionEvidence): void { if (state.evidenceIndex[e.id]) return; const candidate = e.scope === "global" ? applyGlobal(state, e) : applyLocal(state, e); state.evidenceIndex[e.id] = { candidateId: candidate?.id ?? null, evidence: e }; }
function applyRollback(state: CorrectionState, id: string, reason: string, at: number): void {
	const target = state.candidates[state.candidateIndex[id] ?? -1]; if (!target) throw new Error("rollback references unknown correction candidate"); const wasActive = target.status === "promoted"; const successor = target.supersededBy; target.status = "rejected"; target.rejectionReason = reason; target.updatedAt = at; target.contradictionCount = (target.contradictionCount ?? 0) + 1;
	if (target.scope === "global" && target.behaviorCode) { const aggregate = state.aggregates.find((a) => a.behaviorCode === target.behaviorCode); if (aggregate) { aggregate.rejectedCount += aggregate.acceptedCount; aggregate.acceptedCount = 0; aggregate.distinctProjectCount = 0; aggregate.distinctSessionCount = 0; } target.projectIds = []; target.sessionIds = []; return; }
	const predecessors = state.candidates.filter((c) => c.supersededBy === target.id); if (!wasActive && successor) { for (const p of predecessors) p.supersededBy = successor; return; }
	if (wasActive) { const direct = predecessors.filter((c) => c.status === "superseded").sort((a, b) => b.updatedAt - a.updatedAt)[0]; if (direct) { direct.status = "promoted"; delete direct.supersededBy; delete direct.reactivationSessionIds; direct.updatedAt = at; } }
}
export function reduceCorrectionEvent(state: CorrectionState, event: CorrectionEvent): CorrectionState { if (event.kind === "evidence") applyEvidence(state, event.evidence); else applyRollback(state, event.candidateId, event.reason, event.observedAt); return state; }
