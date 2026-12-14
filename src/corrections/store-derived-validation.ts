import type { CorrectionCandidate, CorrectionEvidence, CorrectionState } from "./types.ts";

const INFERRED_SOURCES = new Set<CorrectionEvidence["source"]>([
	"adaptive_inference",
	"git_history",
	"historical_session",
	"imported_session",
]);

function countsTowardGlobalAggregate(evidence: CorrectionEvidence): boolean {
	return evidence.scope === "global"
		&& evidence.verified
		&& evidence.source !== "model_reported"
		&& evidence.source !== "one_off_request"
		&& !INFERRED_SOURCES.has(evidence.source);
}

export function validGlobalAggregateMetadata(state: CorrectionState): boolean {
	const seen = new Set<string>();
	for (const aggregate of state.aggregates) {
		if (seen.has(aggregate.behaviorCode)) return false;
		seen.add(aggregate.behaviorCode);

		const candidateId = `global:${aggregate.behaviorCode}`;
		const candidatePosition = state.candidateIndex[candidateId];
		const candidate = candidatePosition === undefined ? undefined : state.candidates[candidatePosition];
		if (!candidate || candidate.id !== candidateId || candidate.scope !== "global" || candidate.behaviorCode !== aggregate.behaviorCode) return false;

		const evidence: CorrectionEvidence[] = [];
		for (const id of candidate.evidenceIds) {
			const item = state.evidenceIndex[id]?.evidence;
			if (!item || item.scope !== "global" || item.behaviorCode !== aggregate.behaviorCode) return false;
			evidence.push(item);
		}
		const counted = evidence.filter(countsTowardGlobalAggregate);
		const accepted = counted.filter((item) => item.outcome === "accepted").length;
		const failed = counted.filter((item) => item.outcome === "failed").length;
		const rejected = counted.filter((item) => item.outcome === "rejected").length;

		// A rollback only transfers the current accepted bucket into rejected and
		// clears the active distinct-digest sets. These invariants therefore remain
		// derivable even when the checkpoint does not retain rollback events itself.
		if (aggregate.failedCount !== failed) return false;
		if (aggregate.acceptedCount + aggregate.rejectedCount !== accepted + rejected) return false;
		if (aggregate.distinctProjectCount !== candidate.projectIds.length || aggregate.distinctSessionCount !== candidate.sessionIds.length) return false;
		if (candidate.status !== "rejected" && (aggregate.acceptedCount !== accepted || aggregate.rejectedCount !== rejected)) return false;
	}

	for (const candidate of state.candidates) {
		if (candidate.scope !== "global" || candidate.evidenceIds.length === 0) continue;
		if (!candidate.behaviorCode || !seen.has(candidate.behaviorCode)) return false;
	}
	return true;
}

function sameConflictDomain(candidate: CorrectionCandidate, successor: CorrectionCandidate): boolean {
	return Boolean(candidate.conflictKey)
		&& candidate.ontology === successor.ontology
		&& candidate.scope === successor.scope
		&& candidate.projectId === successor.projectId
		&& candidate.conflictKey === successor.conflictKey;
}

export function validSupersessionBindings(state: CorrectionState): boolean {
	for (const candidate of state.candidates) {
		// Evidence-less v3 snapshots are the explicit migration-compatibility case.
		if (candidate.evidenceIds.length === 0 || candidate.supersededBy === undefined) continue;
		const successorPosition = state.candidateIndex[candidate.supersededBy];
		const successor: CorrectionCandidate | undefined = successorPosition === undefined ? undefined : state.candidates[successorPosition];
		if (!successor || successor.id === candidate.id || successor.evidenceIds.length === 0 || !sameConflictDomain(candidate, successor)) return false;
	}

	for (const candidate of state.candidates) {
		if (candidate.evidenceIds.length === 0) continue;
		const seen = new Set<string>([candidate.id]);
		let current: CorrectionCandidate | undefined = candidate;
		while (current?.supersededBy !== undefined) {
			const successorPosition: number | undefined = state.candidateIndex[current.supersededBy];
			const successor: CorrectionCandidate | undefined = successorPosition === undefined ? undefined : state.candidates[successorPosition];
			if (!successor || seen.has(successor.id)) return false;
			seen.add(successor.id);
			current = successor;
		}
	}
	return true;
}
