import { chmodSync, closeSync, existsSync, fsyncSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { runtimeHome } from "../profile/runtime.ts";
import { withDirLock } from "../utils/dir-lock.ts";
import { assertNoSymlinkAncestors } from "../utils/private-path.ts";
import { preferenceTextIsSafe } from "./preference-safety.ts";
import { validGlobalAggregateMetadata, validSupersessionBindings } from "./store-derived-validation.ts";
import { correctionStateHash, emptyCorrectionState, GENESIS_EVENT_HASH, reduceCorrectionEvent, sealCorrectionState } from "./reducer.ts";
import { BEHAVIOR_CODES, ONTOLOGY_CLASSES, type CorrectionCandidate, type CorrectionEvent, type CorrectionEvidence, type CorrectionState, type CorrectionStoreOptions, type EvidenceIndexEntry, type OutcomeAggregate } from "./types.ts";

const LOCK_WAIT_MS = 5_000; const MAX_FRAME = 1_000_000; const EVENT_READ_CHUNK_BYTES = MAX_FRAME + 1;
const INFERRED_SOURCES = new Set<CorrectionEvidence["source"]>(["adaptive_inference", "git_history", "historical_session", "imported_session"]);
const CORRECTION_SOURCES = new Set<CorrectionEvidence["source"]>(["explicit_correction", "verified_behavior", "model_reported", "one_off_request", "adaptive_inference", "git_history", "historical_session", "imported_session"]);
const EVIDENCE_ID = /^[a-f0-9]{64}$/;
interface EventFrame { version: 1; seq: number; prevHash: string; hash: string; event: CorrectionEvent }
interface EventLogSnapshot { fd: number; fileEnd: number }
function isObject(v: unknown): v is Record<string, unknown> { return typeof v === "object" && v !== null && !Array.isArray(v); }
function isStringArray(v: unknown): v is string[] { return Array.isArray(v) && v.every((item) => typeof item === "string"); }
function isNonNegativeSafeInteger(v: unknown): v is number { return Number.isSafeInteger(v) && (v as number) >= 0; }
function canonicalCleanText(value: unknown, max: number): value is string {
	if (typeof value !== "string") return false;
	const normalized = value.trim().replace(/\s+/g, " ");
	return normalized.length > 0 && normalized.length <= max && normalized === value;
}
function safeCanonicalText(value: unknown, max: number): value is string { return canonicalCleanText(value, max) && preferenceTextIsSafe(value); }
function canonicalIdentity(value: string): string { return value.toLocaleLowerCase("en-US").replace(/[^\p{L}\p{N}]+/gu, " ").trim(); }
function localCandidateKey(ontology: string, scope: string, projectId: string, topic: string, statement: string): string {
	return createHash("sha256").update([ontology, scope, projectId, canonicalIdentity(topic), canonicalIdentity(statement)].join("\0")).digest("hex");
}
export function correctionStoreDir(home: string = runtimeHome()): string {
	const primary = join(home, ".nakata");
	const legacy = join(home, ".svelka");
	try {
		if (existsSync(primary) && lstatSync(primary).isDirectory() && !lstatSync(primary).isSymbolicLink()) {
			if (!existsSync(legacy) || realpathSync(legacy) === realpathSync(primary)) {
				return join(primary, "corrections");
			}
		}
	} catch {
		// Fall back to the legacy lexical path. Existing hardening will reject
		// unsafe/symlinked trees rather than following an unexpected target.
	}
	return join(legacy, "corrections");
}
function dirFor(o?: CorrectionStoreOptions): string { return correctionStoreDir(o?.home ?? runtimeHome()); }
function assertNotSymlink(path: string): void {
	assertNoSymlinkAncestors(path, "correction store");
}
function assertStorePath(home: string, path: string): void {
	const boundary = resolve(home); const target = resolve(path); const rel = relative(boundary, target);
	if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error("correction store path escapes runtime home");
	assertNotSymlink(target);
}

function point(o: CorrectionStoreOptions | undefined, p: Parameters<NonNullable<CorrectionStoreOptions["failureInjector"]>>[0]): void { o?.onDurabilityPoint?.(p); o?.failureInjector?.(p); }
function durableCreate(path: string, content: string): void { assertNotSymlink(path); const fd = openSync(path, "wx", 0o600); try { writeFileSync(fd, content); fsyncSync(fd); } finally { closeSync(fd); } chmodSync(path, 0o600); }
function syncDir(path: string): void { const fd = openSync(path, "r"); try { fsyncSync(fd); } finally { closeSync(fd); } }
function atomicWrite(path: string, content: string, o?: CorrectionStoreOptions): void {
	assertNotSymlink(path); const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	try {
		durableCreate(tmp, content); point(o, "after_state_temp_fsync"); renameSync(tmp, path); chmodSync(path, 0o600); point(o, "after_state_rename"); syncDir(dirname(path)); point(o, "after_parent_fsync");
	} catch (error) {
		try { rmSync(tmp, { force: true }); } catch { /* best-effort crash-artifact cleanup */ }
		throw error;
	}
}
function withLock<T>(o: CorrectionStoreOptions | undefined, fn: (dir: string) => T): T {
	const home = o?.home ?? runtimeHome(); const dir = dirFor(o); assertStorePath(home, dir); mkdirSync(dir, { recursive: true, mode: 0o700 }); assertStorePath(home, dir); chmodSync(dir, 0o700);
	try {
		return withDirLock(join(dir, ".state.lock"), () => fn(dir), LOCK_WAIT_MS);
	} catch (error) {
		if (error instanceof Error && error.message.startsWith("dir-lock timeout acquiring ")) throw new Error("correction store lock timeout");
		throw error;
	}
}
export function storeSalt(o?: CorrectionStoreOptions): Buffer {
	return withLock(o, (dir) => { const path = join(dir, "salt"); assertNotSymlink(path); if (existsSync(path)) { const hex = readFileSync(path, "utf8"); if (!/^[a-f0-9]{64}$/.test(hex)) throw new Error("correction salt is invalid"); return Buffer.from(hex, "hex"); } const raw = randomBytes(32); atomicWrite(path, raw.toString("hex"), o); return raw; });
}

function validEvidence(v: unknown): v is CorrectionEvidence {
	if (!isObject(v) || typeof v.id !== "string" || !EVIDENCE_ID.test(v.id) || !CORRECTION_SOURCES.has(v.source as CorrectionEvidence["source"]) || !ONTOLOGY_CLASSES.includes(v.ontology as any) || !["project", "personal", "global"].includes(v.scope as string) || typeof v.verified !== "boolean" || !["accepted", "failed", "rejected"].includes(v.outcome as string) || !isNonNegativeSafeInteger(v.observedAt)) return false;
	if (v.source === "explicit_correction" && (!v.verified || v.outcome !== "accepted")) return false;
	if (INFERRED_SOURCES.has(v.source as CorrectionEvidence["source"]) && v.verified) return false;
	if ((v.conflictKey === undefined) !== (v.polarity === undefined)) return false;
	if (v.conflictKey !== undefined && v.source === "one_off_request") return false;
	if (v.scope === "global") return BEHAVIOR_CODES.includes(v.behaviorCode as any) && v.candidateKey === `global:${v.behaviorCode}` && typeof v.projectDigest === "string" && EVIDENCE_ID.test(v.projectDigest) && typeof v.sessionDigest === "string" && EVIDENCE_ID.test(v.sessionDigest) && ["topic", "statement", "projectId", "sessionId", "conflictKey", "polarity"].every((k) => v[k] === undefined);
	if (v.behaviorCode !== undefined || v.projectDigest !== undefined || v.sessionDigest !== undefined) return false;
	if (!safeCanonicalText(v.topic, 100) || !safeCanonicalText(v.statement, 500) || !safeCanonicalText(v.sessionId, 200) || typeof v.candidateKey !== "string") return false;
	if (v.scope === "project") {
		if (!safeCanonicalText(v.projectId, 200)) return false;
	} else if (v.projectId !== undefined) return false;
	if (v.conflictKey !== undefined && (!safeCanonicalText(v.conflictKey, 100) || !safeCanonicalText(v.polarity, 100))) return false;
	const candidateKey = localCandidateKey(v.ontology as string, v.scope as string, v.scope === "project" ? v.projectId as string : "", v.topic, v.statement);
	if (v.candidateKey !== candidateKey) return false;
	return v.id === createHash("sha256").update([
		v.sessionId,
		v.scope === "project" ? v.projectId as string : "",
		v.source as string,
		candidateKey,
		String(v.verified),
		v.outcome as string,
		(v.conflictKey as string | undefined) ?? "",
		(v.polarity as string | undefined) ?? "",
	].join("\0")).digest("hex");
}
function expectedEvidenceCandidateId(evidence: CorrectionEvidence): string | null {
	if (evidence.scope === "global") return evidence.candidateKey!;
	if (evidence.source === "one_off_request") return null;
	return (evidence.verified && evidence.outcome === "accepted") || INFERRED_SOURCES.has(evidence.source)
		? evidence.candidateKey!
		: null;
}
function validRollbackReason(value: unknown): value is string { return safeCanonicalText(value, 200); }
function validEvent(v: unknown): v is CorrectionEvent { return isObject(v) && ((v.kind === "evidence" && validEvidence(v.evidence)) || (v.kind === "rollback" && typeof v.candidateId === "string" && validRollbackReason(v.reason) && isNonNegativeSafeInteger(v.observedAt))); }
function frameHash(seq: number, prev: string, event: CorrectionEvent): string { return createHash("sha256").update(`${seq}\0${prev}\0${JSON.stringify(event)}`).digest("hex"); }
function validFrame(v: unknown): v is EventFrame { return isObject(v) && Number.isSafeInteger(v.seq) && (v.seq as number) > 0 && v.version === 1 && typeof v.prevHash === "string" && typeof v.hash === "string" && validEvent(v.event) && v.hash === frameHash(v.seq as number, v.prevHash, v.event); }
function validCandidate(v: unknown): v is CorrectionCandidate {
	if (!isObject(v) || typeof v.id !== "string" || !ONTOLOGY_CLASSES.includes(v.ontology as any) || !["project", "personal", "global"].includes(v.scope as string) || !["candidate", "promoted", "rejected", "superseded"].includes(v.status as string) || (!isStringArray(v.evidenceIds) || !isStringArray(v.sessionIds) || !isStringArray(v.projectIds)) || !Number.isFinite(v.confidence) || (v.confidence as number) < 0 || (v.confidence as number) > 1 || !isNonNegativeSafeInteger(v.createdAt) || !isNonNegativeSafeInteger(v.updatedAt)) return false;
	if (!["projectId", "topic", "statement", "conflictKey", "polarity", "supersededBy", "rejectionReason"].every((k) => v[k] === undefined || typeof v[k] === "string")) return false;
	if (v.reactivationSessionIds !== undefined && (!Array.isArray(v.reactivationSessionIds) || !v.reactivationSessionIds.every((x) => typeof x === "string"))) return false;
	if (v.lastObservedAt !== undefined && !isNonNegativeSafeInteger(v.lastObservedAt)) return false;
	if (!["reinforcementCount", "contradictionCount"].every((k) => v[k] === undefined || isNonNegativeSafeInteger(v[k]))) return false;
	if ((v.conflictKey === undefined) !== (v.polarity === undefined)) return false;
	if (v.scope === "global") {
		if (!BEHAVIOR_CODES.includes(v.behaviorCode as any) || !["projectId", "topic", "statement", "conflictKey", "polarity"].every((k) => v[k] === undefined)) return false;
		return v.evidenceIds.length === 0 || v.id === `global:${v.behaviorCode}`;
	}
	if (v.behaviorCode !== undefined || typeof v.topic !== "string" || !v.topic.trim() || v.topic.length > 100 || typeof v.statement !== "string" || !v.statement.trim() || v.statement.length > 500) return false;
	if (v.scope === "project") {
		if (typeof v.projectId !== "string" || !v.projectId.trim() || v.projectId.length > 200) return false;
	} else if (v.projectId !== undefined) return false;
	if (v.conflictKey !== undefined && (typeof v.conflictKey !== "string" || !v.conflictKey.trim() || v.conflictKey.length > 100 || typeof v.polarity !== "string" || !v.polarity.trim() || v.polarity.length > 100)) return false;
	return v.evidenceIds.length === 0 || v.id === localCandidateKey(v.ontology as string, v.scope as string, v.scope === "project" ? v.projectId as string : "", v.topic, v.statement);
}
function validAggregate(v: unknown): v is OutcomeAggregate { return isObject(v) && BEHAVIOR_CODES.includes(v.behaviorCode as any) && ["acceptedCount", "failedCount", "rejectedCount", "distinctProjectCount", "distinctSessionCount"].every((k) => isNonNegativeSafeInteger(v[k])); }
function promotedCandidateHasCurrentAuthority(state: CorrectionState, candidate: CorrectionCandidate): boolean {
	// Legacy v3 snapshots predate evidence-backed candidates. Preserve those exact
	// evidence-less records, but do not trust a populated checkpoint that current
	// reducer semantics could not promote from its authoritative evidence log.
	if (candidate.status !== "promoted" || candidate.evidenceIds.length === 0) return true;
	const evidence = candidate.evidenceIds.map((id) => state.evidenceIndex[id]?.evidence).filter((item): item is CorrectionEvidence => Boolean(item));
	if (candidate.scope === "global") {
		const accepted = evidence.filter((item) => item.verified && item.outcome === "accepted" && item.source !== "model_reported" && item.source !== "one_off_request" && !INFERRED_SOURCES.has(item.source));
		return new Set(accepted.map((item) => item.projectDigest).filter(Boolean)).size >= 3
			&& new Set(accepted.map((item) => item.sessionDigest).filter(Boolean)).size >= 3;
	}
	if (evidence.some((item) => item.source === "explicit_correction" && item.verified && item.outcome === "accepted")) return true;
	const verifiedSessions = new Set(evidence
		.filter((item) => item.source === "verified_behavior" && item.verified && item.outcome === "accepted")
		.map((item) => item.sessionId)
		.filter(Boolean));
	return verifiedSessions.size >= 2;
}
function uniqueStrings(values: string[]): boolean { return new Set(values).size === values.length; }
function exactStrings(actual: string[], expected: string[]): boolean { return actual.length === expected.length && actual.every((value, index) => value === expected[index]); }
function validDerivedCandidateMetadata(state: CorrectionState, candidate: CorrectionCandidate): boolean {
	// Evidence-less v3 candidates predate the current event-derived metadata and
	// remain readable for migration compatibility. Once a candidate is backed by
	// authoritative events, however, its ranking/quorum metadata must agree with
	// those events rather than trusting a self-hashed checkpoint in isolation.
	if (candidate.evidenceIds.length === 0) return true;
	if (!uniqueStrings(candidate.evidenceIds) || !uniqueStrings(candidate.sessionIds) || !uniqueStrings(candidate.projectIds)) return false;
	if (candidate.reactivationSessionIds !== undefined) {
		if (!uniqueStrings(candidate.reactivationSessionIds) || !candidate.reactivationSessionIds.every((id) => candidate.sessionIds.includes(id))) return false;
	}
	const evidence: CorrectionEvidence[] = [];
	for (const id of candidate.evidenceIds) {
		const item = state.evidenceIndex[id]?.evidence;
		if (!item) return false;
		evidence.push(item);
	}
	const firstConflict = evidence.find((item) => item.conflictKey !== undefined);
	if (firstConflict) {
		if (candidate.conflictKey !== firstConflict.conflictKey || candidate.polarity !== firstConflict.polarity) return false;
	} else if (candidate.conflictKey !== undefined || candidate.polarity !== undefined) return false;
	const last = evidence[evidence.length - 1]!;
	if (candidate.lastObservedAt === undefined || candidate.lastObservedAt !== last.observedAt) return false;
	if (candidate.scope === "global") {
		const quorumEvidence = evidence.filter((item) => item.verified && item.outcome === "accepted" && item.source !== "model_reported" && item.source !== "one_off_request" && !INFERRED_SOURCES.has(item.source));
		if (candidate.status === "rejected") {
			const aggregate = state.aggregates.find((item) => item.behaviorCode === candidate.behaviorCode);
			if (!candidate.rejectionReason?.trim() || candidate.contradictionCount === undefined || candidate.contradictionCount < 1 || !aggregate) return false;
			if (aggregate.distinctProjectCount !== candidate.projectIds.length || aggregate.distinctSessionCount !== candidate.sessionIds.length) return false;
			return candidate.projectIds.every((id) => quorumEvidence.some((item) => item.projectDigest === id))
				&& candidate.sessionIds.every((id) => quorumEvidence.some((item) => item.sessionDigest === id));
		}
		for (const item of quorumEvidence) {
			if (!item.projectDigest || !candidate.projectIds.includes(item.projectDigest) || !item.sessionDigest || !candidate.sessionIds.includes(item.sessionDigest)) return false;
		}
		return true;
	}
	const first = evidence[0]!;
	if (candidate.ontology !== first.ontology || candidate.scope !== first.scope || candidate.projectId !== first.projectId || candidate.topic !== first.topic || candidate.statement !== first.statement) return false;
	if (candidate.reinforcementCount === undefined || candidate.contradictionCount === undefined) return false;
	const expectedSessions: string[] = [];
	const expectedProjects: string[] = [];
	for (const item of evidence) {
		if (item.sessionId && !expectedSessions.includes(item.sessionId)) expectedSessions.push(item.sessionId);
		if (item.projectId && !expectedProjects.includes(item.projectId)) expectedProjects.push(item.projectId);
	}
	if (!exactStrings(candidate.sessionIds, expectedSessions) || !exactStrings(candidate.projectIds, expectedProjects)) return false;
	const accepted = evidence.filter((item) => item.outcome === "accepted").length;
	if (candidate.reinforcementCount !== accepted) return false;
	if (candidate.contradictionCount < evidence.length - accepted) return false;
	if (candidate.status === "candidate" && candidate.confidence > 0.95) return false;
	if (candidate.status === "promoted" && candidate.confidence < 0.99) return false;
	if (candidate.status === "rejected" && (!candidate.rejectionReason?.trim() || candidate.contradictionCount < 1)) return false;
	if (candidate.status === "superseded" && (!candidate.supersededBy || candidate.reactivationSessionIds === undefined)) return false;
	return true;
}
function validIndex(state: CorrectionState): boolean {
	if (state.eventCount === 0 && (Object.keys(state.evidenceIndex).length !== 0 || state.aggregates.length !== 0 || state.candidates.some((candidate) => candidate.evidenceIds.length !== 0))) return false;
	if (Object.keys(state.candidateIndex).length !== state.candidates.length) return false;
	for (let i = 0; i < state.candidates.length; i++) if (state.candidateIndex[state.candidates[i]!.id] !== i) return false;
	for (const [id, rawEntry] of Object.entries(state.evidenceIndex)) {
		if (!isObject(rawEntry)) return false;
		const evidence = rawEntry.evidence;
		const candidateId = rawEntry.candidateId;
		if (!validEvidence(evidence) || evidence.id !== id) return false;
		if (candidateId !== null && typeof candidateId !== "string") return false;
		if (candidateId !== expectedEvidenceCandidateId(evidence)) return false;
		if (candidateId !== null) {
			const candidatePosition = state.candidateIndex[candidateId];
			if (candidatePosition === undefined || !state.candidates[candidatePosition]?.evidenceIds.includes(id)) return false;
		}
	}
	if (!validGlobalAggregateMetadata(state) || !validSupersessionBindings(state)) return false;
	for (const candidate of state.candidates) {
		if (!candidate.evidenceIds.every((id) => state.evidenceIndex[id]?.candidateId === candidate.id)) return false;
		if (!validDerivedCandidateMetadata(state, candidate)) return false;
		if (!promotedCandidateHasCurrentAuthority(state, candidate)) return false;
	}
	return true;
}
function parseState(path: string): CorrectionState | undefined {
	if (!existsSync(path)) return undefined;
	assertNotSymlink(path);
	let v: unknown;
	try { v = JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; }
	if (!isObject(v) || v.version !== 3 || !isNonNegativeSafeInteger(v.lastEventOffset) || !isNonNegativeSafeInteger(v.eventCount) || typeof v.lastEventHash !== "string" || typeof v.stateHash !== "string" || !Array.isArray(v.candidates) || !v.candidates.every(validCandidate) || !isObject(v.candidateIndex) || !isObject(v.evidenceIndex) || !Array.isArray(v.aggregates) || !v.aggregates.every(validAggregate)) return undefined;
	const state = v as unknown as CorrectionState;
	return state.stateHash === correctionStateHash(state) ? state : undefined;
}
function openEventLogSnapshot(path: string): EventLogSnapshot | undefined {
	if (!existsSync(path)) return undefined;
	assertNotSymlink(path);
	const fd = openSync(path, "r");
	try {
		const stats = fstatSync(fd);
		if (!stats.isFile()) throw new Error("correction event log is not a regular file");
		return { fd, fileEnd: stats.size };
	} catch (error) {
		closeSync(fd);
		throw error;
	}
}
function readChunk(fd: number, offset: number, fileEnd: number): { frames: EventFrame[]; validEnd: number } {
	if (offset > fileEnd) throw new Error("checkpoint exceeds event log");
	const remaining = fileEnd - offset;
	if (remaining === 0) return { frames: [], validEnd: offset };
	const length = Math.min(remaining, EVENT_READ_CHUNK_BYTES);
	const buffer = Buffer.alloc(length);
	let read = 0;
	while (read < length) {
		const count = readSync(fd, buffer, read, length - read, offset + read);
		if (count === 0) break;
		read += count;
	}
	if (read !== length) throw new Error("correction event log changed during read");
	const lastNewline = buffer.lastIndexOf(0x0a);
	if (lastNewline < 0) {
		if (remaining > MAX_FRAME) throw new Error("correction event frame exceeds maximum size");
		return { frames: [], validEnd: offset };
	}
	const complete = buffer.subarray(0, lastNewline + 1);
	const lines = complete.toString("utf8").split("\n");
	lines.pop();
	const frames = lines.map((line) => {
		if (line.length === 0) throw new Error("correction event frame is empty");
		if (Buffer.byteLength(line) > MAX_FRAME) throw new Error("correction event frame exceeds maximum size");
		let value: unknown;
		try { value = JSON.parse(line); } catch { throw new Error("correction event frame is corrupt"); }
		if (!validFrame(value)) throw new Error("correction event frame checksum is invalid");
		return value;
	});
	return { frames, validEnd: offset + complete.length };
}
function frameBeforeOffset(path: string, offset: number): EventFrame | undefined {
	if (offset === 0 || !isNonNegativeSafeInteger(offset)) return undefined;
	assertNotSymlink(path);
	const fd = openSync(path, "r");
	try {
		const size = fstatSync(fd).size;
		if (offset > size) return undefined;
		const start = Math.max(0, offset - (MAX_FRAME + 1));
		const buffer = Buffer.alloc(offset - start);
		let read = 0;
		while (read < buffer.length) {
			const count = readSync(fd, buffer, read, buffer.length - read, start + read);
			if (count === 0) break;
			read += count;
		}
		if (read !== buffer.length) return undefined;
		const raw = buffer.toString("utf8");
		if (!raw.endsWith("\n")) return undefined;
		const withoutFinal = raw.slice(0, -1);
		const boundary = withoutFinal.lastIndexOf("\n");
		const line = withoutFinal.slice(boundary + 1);
		if (Buffer.byteLength(line) > MAX_FRAME) return undefined;
		let value: unknown;
		try { value = JSON.parse(line); } catch { return undefined; }
		return validFrame(value) ? value : undefined;
	} finally { closeSync(fd); }
}
function assertLogCoversCheckpoint(path: string, state: CorrectionState): void {
	assertNotSymlink(path);
	if (state.eventCount > 0 && (!existsSync(path) || statSync(path).size < state.lastEventOffset)) throw new Error("authoritative correction event log is missing or shorter than its checkpoint");
}
function replay(dir: string, checkpoint?: CorrectionState): { state: CorrectionState; changed: boolean; trailing: boolean } {
	const path = join(dir, "evidence.jsonl"); let state = checkpoint; let rebuilt = false;
	if (state && !validIndex(state)) { state = undefined; rebuilt = true; }
	if (state) {
		assertLogCoversCheckpoint(path, state);
		const frame = existsSync(path) ? frameBeforeOffset(path, state.lastEventOffset) : undefined;
		const validEmpty = state.lastEventOffset === 0 && state.eventCount === 0 && state.lastEventHash === GENESIS_EVENT_HASH;
		const validBound = frame?.seq === state.eventCount && frame.hash === state.lastEventHash;
		if (!validEmpty && !validBound) { state = undefined; rebuilt = true; }
	}
	if (!state) { state = emptyCorrectionState(); rebuilt = true; }
	const initialOffset = state.lastEventOffset;
	let expected = state.lastEventHash; let seq = state.eventCount + 1; let cursor = initialOffset; let trailing = false;
	const snapshot = openEventLogSnapshot(path);
	try {
		const fileEnd = snapshot?.fileEnd ?? 0;
		while (cursor < fileEnd) {
			const chunk = readChunk(snapshot!.fd, cursor, fileEnd);
			for (const frame of chunk.frames) { if (frame.seq !== seq || frame.prevHash !== expected) throw new Error("correction event hash chain is broken"); reduceCorrectionEvent(state, frame.event); expected = frame.hash; seq++; }
			if (chunk.validEnd === cursor) { trailing = true; break; }
			cursor = chunk.validEnd;
		}
		if (cursor < fileEnd) trailing = true;
	} finally {
		if (snapshot) closeSync(snapshot.fd);
	}
	const changed = rebuilt || cursor !== initialOffset; state.lastEventOffset = cursor; state.eventCount = seq - 1; state.lastEventHash = expected;
	return { state: sealCorrectionState(state), changed, trailing };
}
interface FileStatStamp { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }
interface CachedCorrectionState { stateStamp: FileStatStamp | null; logStamp: FileStatStamp | null; state: CorrectionState }
const MAX_STATE_CACHE_ENTRIES = 64;
const READ_STATE_CACHE = new Map<string, CachedCorrectionState>();
function sameFileStatStamp(a: FileStatStamp | null, b: FileStatStamp | null): boolean {
	if (a === b) return true;
	if (a === null || b === null) return false;
	return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}
type StoreFileStatResult = { ok: true; stamp: FileStatStamp | null } | { ok: false };
function statStoreFile(path: string): StoreFileStatResult {
	const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
	if (!st) return { ok: true, stamp: null };
	if (st.isSymbolicLink()) assertNotSymlink(path);
	if (!st.isFile()) return { ok: false };
	return { ok: true, stamp: { dev: st.dev, ino: st.ino, size: st.size, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs } };
}
function cloneCandidate(candidate: CorrectionCandidate): CorrectionCandidate {
	const copy: CorrectionCandidate = {
		...candidate,
		evidenceIds: [...candidate.evidenceIds],
		sessionIds: [...candidate.sessionIds],
		projectIds: [...candidate.projectIds],
	};
	if (candidate.reactivationSessionIds !== undefined) copy.reactivationSessionIds = [...candidate.reactivationSessionIds];
	return copy;
}
function cloneCorrectionState(state: CorrectionState): CorrectionState {
	const candidates = new Array<CorrectionCandidate>(state.candidates.length);
	for (let i = 0; i < state.candidates.length; i += 1) candidates[i] = cloneCandidate(state.candidates[i]!);
	const evidenceIndex: Record<string, EvidenceIndexEntry> = {};
	const evidenceKeys = Object.keys(state.evidenceIndex);
	for (let i = 0; i < evidenceKeys.length; i += 1) {
		const id = evidenceKeys[i]!;
		const entry = state.evidenceIndex[id]!;
		evidenceIndex[id] = { candidateId: entry.candidateId, evidence: { ...entry.evidence } };
	}
	const aggregates = new Array<OutcomeAggregate>(state.aggregates.length);
	for (let i = 0; i < state.aggregates.length; i += 1) aggregates[i] = { ...state.aggregates[i]! };
	return {
		version: state.version,
		lastEventOffset: state.lastEventOffset,
		eventCount: state.eventCount,
		lastEventHash: state.lastEventHash,
		stateHash: state.stateHash,
		candidates,
		candidateIndex: { ...state.candidateIndex },
		evidenceIndex,
		aggregates,
	};
}
function setCachedState(key: string, entry: CachedCorrectionState): void {
	if (READ_STATE_CACHE.has(key)) READ_STATE_CACHE.delete(key);
	else if (READ_STATE_CACHE.size >= MAX_STATE_CACHE_ENTRIES) {
		const oldest = READ_STATE_CACHE.keys().next().value;
		if (oldest !== undefined) READ_STATE_CACHE.delete(oldest);
	}
	READ_STATE_CACHE.set(key, entry);
}
export function readCorrectionState(o?: CorrectionStoreOptions): CorrectionState {
	const home = o?.home ?? runtimeHome(); const dir = dirFor(o); const cacheKey = resolve(dir);
	assertStorePath(home, dir);
	const dirStat = lstatSync(cacheKey, { bigint: true, throwIfNoEntry: false });
	if (!dirStat || !dirStat.isDirectory()) {
		READ_STATE_CACHE.delete(cacheKey);
		return emptyCorrectionState();
	}
	const statePath = join(cacheKey, "state.json");
	const logPath = join(cacheKey, "evidence.jsonl");
	const beforeStateStat = statStoreFile(statePath);
	const beforeLogStat = statStoreFile(logPath);
	if (beforeStateStat.ok && beforeLogStat.ok) {
		const cached = READ_STATE_CACHE.get(cacheKey);
		if (cached && sameFileStatStamp(cached.stateStamp, beforeStateStat.stamp) && sameFileStatStamp(cached.logStamp, beforeLogStat.stamp)) {
			READ_STATE_CACHE.delete(cacheKey);
			READ_STATE_CACHE.set(cacheKey, cached);
			return cloneCorrectionState(cached.state);
		}
	} else {
		READ_STATE_CACHE.delete(cacheKey);
	}
	for (let i = 0; i < 2; i++) {
		const result = replay(cacheKey, parseState(statePath));
		if (!result.trailing || i === 1) {
			if (!result.trailing && beforeStateStat.ok && beforeLogStat.ok) {
				const afterStateStat = statStoreFile(statePath);
				const afterLogStat = statStoreFile(logPath);
				if (afterStateStat.ok && afterLogStat.ok && sameFileStatStamp(beforeStateStat.stamp, afterStateStat.stamp) && sameFileStatStamp(beforeLogStat.stamp, afterLogStat.stamp)) {
					setCachedState(cacheKey, { stateStamp: afterStateStat.stamp, logStamp: afterLogStat.stamp, state: cloneCorrectionState(result.state) });
				}
			}
			return result.state;
		}
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
	}
	return emptyCorrectionState();
}
export function readCorrectionEvidence(o?: CorrectionStoreOptions): CorrectionEvidence[] {
	const home = o?.home ?? runtimeHome(); const dir = dirFor(o); assertStorePath(home, dir); if (!existsSync(dir)) return [];
	const path = join(dir, "evidence.jsonl"); const checkpoint = parseState(join(dir, "state.json")); if (checkpoint) assertLogCoversCheckpoint(path, checkpoint);
	for (let attempt = 0; attempt < 2; attempt++) {
		const evidence: CorrectionEvidence[] = []; let previous = GENESIS_EVENT_HASH; let seq = 1; let cursor = 0; let trailing = false;
		const snapshot = openEventLogSnapshot(path);
		try {
			const fileEnd = snapshot?.fileEnd ?? 0;
			while (cursor < fileEnd) {
				const chunk = readChunk(snapshot!.fd, cursor, fileEnd);
				for (const frame of chunk.frames) {
					if (frame.seq !== seq || frame.prevHash !== previous) throw new Error("correction event hash chain is broken");
					previous = frame.hash; seq++;
					if (frame.event.kind === "evidence") evidence.push(frame.event.evidence);
				}
				if (chunk.validEnd === cursor) { trailing = true; break; }
				cursor = chunk.validEnd;
			}
			if (cursor < fileEnd) trailing = true;
		} finally {
			if (snapshot) closeSync(snapshot.fd);
		}
		if (!trailing || attempt === 1) return evidence;
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
	}
	return [];
}
export function updateCorrectionStore<T>(o: CorrectionStoreOptions | undefined, fn: (state: CorrectionState) => { result: T | ((s: CorrectionState) => T); event?: CorrectionEvent }): T {
	return withLock(o, (dir) => {
		const cacheKey = resolve(dir);
		READ_STATE_CACHE.delete(cacheKey);
		try {
			const path = join(dir, "evidence.jsonl"); const current = replay(dir, parseState(join(dir, "state.json"))); if (current.trailing) { truncateSync(path, current.state.lastEventOffset); const fd = openSync(path, "r+"); try { fsyncSync(fd); } finally { closeSync(fd); } }
			const update = fn(current.state); let changed = current.changed || current.trailing;
			if (update.event) {
				if (!validEvent(update.event)) throw new Error("correction event is invalid");
				if (update.event.kind === "rollback" && current.state.candidateIndex[update.event.candidateId] === undefined) throw new Error("correction rollback references unknown candidate");
				if (update.event.kind === "evidence" && current.state.evidenceIndex[update.event.evidence.id] !== undefined) throw new Error("correction evidence already exists");
				const appendOffset = current.state.lastEventOffset;
				const seq = current.state.eventCount + 1; const prevHash = current.state.lastEventHash; const frame: EventFrame = { version: 1, seq, prevHash, hash: frameHash(seq, prevHash, update.event), event: update.event }; const line = `${JSON.stringify(frame)}\n`; if (Buffer.byteLength(line) - 1 > MAX_FRAME) throw new Error("correction event frame exceeds maximum size"); assertNotSymlink(path); const createsLog = !existsSync(path); const fd = openSync(path, "a", 0o600); try { writeFileSync(fd, line); fsyncSync(fd); } finally { closeSync(fd); } chmodSync(path, 0o600); if (createsLog) { syncDir(dir); point(o, "after_event_parent_fsync"); }
				try {
					reduceCorrectionEvent(current.state, update.event);
				} catch (error) {
					try { truncateSync(path, appendOffset); const rollbackFd = openSync(path, "r"); try { fsyncSync(rollbackFd); } finally { closeSync(rollbackFd); } } catch { /* best-effort log rollback */ }
					throw error;
				}
				current.state.lastEventOffset += Buffer.byteLength(line); current.state.eventCount = seq; current.state.lastEventHash = frame.hash; changed = true; point(o, "after_event_append");
			}
			if (changed) atomicWrite(join(dir, "state.json"), `${JSON.stringify(sealCorrectionState(current.state), null, 2)}\n`, o); return typeof update.result === "function" ? (update.result as (s: CorrectionState) => T)(current.state) : update.result;
		} finally {
			READ_STATE_CACHE.delete(cacheKey);
		}
	});
}
