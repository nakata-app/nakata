import { createHash, createHmac } from "node:crypto";
import { trustedDigests } from "./internal.ts";
import { preferenceTextIsSafe } from "./preference-safety.ts";
import { storeSalt, updateCorrectionStore } from "./store.ts";
import { BEHAVIOR_CODES, ONTOLOGY_CLASSES, CorrectionInputError, type CorrectionCompilerOptions, type CorrectionEvidence, type CorrectionEvidenceInput, type ObserveResult } from "./types.ts";

export { preferenceTextIsSafe } from "./preference-safety.ts";
export { CorrectionInputError } from "./types.ts";

const CORRECTION_SOURCES = ["explicit_correction", "verified_behavior", "model_reported", "one_off_request", "adaptive_inference", "git_history", "historical_session", "imported_session"] as const;
function inputError(message: string): never { throw new CorrectionInputError(message); }
function clean(value: string, field: string, max: number): string { const text = value.trim().replace(/\s+/g, " "); if (!text || text.length > max) inputError(`invalid correction ${field}`); return text; }
function safe(value: string, field: string, max: number): string { const text = clean(value, field, max); if (!preferenceTextIsSafe(value)) inputError(`correction ${field} contains private or raw data`); return text; }
function hash(...values: string[]): string { return createHash("sha256").update(values.join("\0")).digest("hex"); }
function keyed(salt: Buffer, ...values: string[]): string { return createHmac("sha256", salt).update(values.join("\0")).digest("hex"); }
function canonical(v: string): string { return v.toLocaleLowerCase("en-US").replace(/[^\p{L}\p{N}]+/gu, " ").trim(); }
function validObservedAt(value: number): boolean { return Number.isSafeInteger(value) && value >= 0; }
function validate(input: CorrectionEvidenceInput): void {
	if (!ONTOLOGY_CLASSES.includes(input.ontology) || !(CORRECTION_SOURCES as readonly string[]).includes(input.source) || !["project", "personal", "global"].includes(input.scope) || !["accepted", "failed", "rejected"].includes(input.outcome) || typeof input.verified !== "boolean") inputError("invalid correction input");
	if ((input.conflictKey === undefined) !== (input.polarity === undefined) || (input.conflictKey !== undefined && input.source === "one_off_request")) inputError("semantic conflict markers require a persistent correction pair");
	if (input.scope === "global" && !BEHAVIOR_CODES.includes(input.behaviorCode as any)) inputError("global correction requires an allowlisted behavior code");
	if (input.source === "explicit_correction" && (!input.verified || input.outcome !== "accepted")) inputError("explicit correction must be verified accepted evidence");
	if (["adaptive_inference", "git_history", "historical_session", "imported_session"].includes(input.source) && input.verified) inputError("inferred correction evidence cannot self-verify");
}
function trustedLocalRuntime(options: CorrectionCompilerOptions): { project: string; session: string } | undefined {
	const hasProject = options.projectAttestation !== undefined;
	const hasSession = options.sessionAttestation !== undefined;
	if (!hasProject && !hasSession) return undefined;
	if (!hasProject || !hasSession) inputError("local correction runtime attestations must be paired");
	try {
		return trustedDigests(options.projectAttestation, options.sessionAttestation);
	} catch {
		return inputError("local correction runtime attestation is invalid");
	}
}
export class CorrectionCompiler {
	private readonly options: CorrectionCompilerOptions; private readonly now: () => number;
	constructor(options: CorrectionCompilerOptions = {}) { this.options = options; this.now = options.now ?? Date.now; }
	observe(input: CorrectionEvidenceInput): ObserveResult {
		validate(input); const observedAt = this.now(); if (!validObservedAt(observedAt)) throw new Error("correction observedAt must be a non-negative safe integer");
		const global = input.scope === "global"; let evidence: CorrectionEvidence; let candidateKey: string;
		if (global) {
			const trusted = trustedDigests(this.options.projectAttestation, this.options.sessionAttestation); const salt = storeSalt(this.options);
			candidateKey = `global:${input.behaviorCode}`;
			evidence = { id: keyed(salt, trusted.session, trusted.project, input.behaviorCode!, input.ontology, String(input.verified), input.outcome, input.source), candidateKey, source: input.source, ontology: input.ontology, scope: "global", behaviorCode: input.behaviorCode, projectDigest: keyed(salt, "project", trusted.project), sessionDigest: keyed(salt, "session", trusted.session), verified: input.verified, outcome: input.outcome, observedAt };
		} else {
			const trusted = trustedLocalRuntime(this.options);
			const topic = safe(input.topic, "topic", 100); const statement = safe(input.statement, "statement", 500); const sessionId = safe(input.sessionId, "sessionId", 200);
			if (trusted && trusted.session !== hash("runtime-session", sessionId)) inputError("correction session attestation does not match sessionId");
			const projectId = input.scope === "project" ? (input.projectId?.trim() ? safe(input.projectId, "projectId", 200) : undefined) : undefined;
			if (input.scope === "project" && !projectId) inputError("project-scoped correction requires projectId");
			if (trusted && input.scope === "project" && trusted.project !== projectId) inputError("correction project attestation does not match projectId");
			const conflictKey = input.conflictKey ? safe(input.conflictKey, "conflictKey", 100) : undefined; const polarity = input.polarity ? safe(input.polarity, "polarity", 100) : undefined;
			candidateKey = hash(input.ontology, input.scope, projectId ?? "", canonical(topic), canonical(statement));
			const id = hash(sessionId, projectId ?? "", input.source, candidateKey, String(input.verified), input.outcome, conflictKey ?? "", polarity ?? "");
			evidence = { id, candidateKey, source: input.source, ontology: input.ontology, scope: input.scope, topic, statement, sessionId, ...(projectId ? { projectId } : {}), ...(conflictKey ? { conflictKey, polarity } : {}), verified: input.verified, outcome: input.outcome, observedAt };
		}
		return updateCorrectionStore<ObserveResult>(this.options, (state) => {
			const prior = state.evidenceIndex[evidence.id];
			if (prior) { const candidate = prior.candidateId ? state.candidates[state.candidateIndex[prior.candidateId]] : undefined; return { result: { evidence: prior.evidence, ...(candidate ? { candidate } : {}), evidenceCreated: false, candidateStatusChanged: false } }; }
			const previous = state.candidates[state.candidateIndex[candidateKey]]; const previousStatus = previous?.status;
			if (previous?.conflictKey && evidence.conflictKey && (previous.conflictKey !== evidence.conflictKey || previous.polarity !== evidence.polarity)) inputError("correction evidence conflict metadata mismatch");
			return { result: (next) => { const candidate = next.candidates[next.candidateIndex[candidateKey]]; return { evidence, ...(candidate ? { candidate } : {}), evidenceCreated: true, candidateStatusChanged: !previous || candidate?.status !== previousStatus }; }, event: { kind: "evidence", evidence } };
		});
	}
	rollback(candidateId: string, reason: string) {
		const at = this.now(); if (!validObservedAt(at)) throw new Error("correction observedAt must be a non-negative safe integer"); const cleanReason = safe(reason, "rollback reason", 200);
		return updateCorrectionStore(this.options, (state) => { if (!state.candidates[state.candidateIndex[candidateId]]) throw new Error("correction candidate not found"); const event = { kind: "rollback" as const, candidateId, reason: cleanReason, observedAt: at }; return { result: (next) => next.candidates[next.candidateIndex[candidateId]]!, event }; });
	}
}
