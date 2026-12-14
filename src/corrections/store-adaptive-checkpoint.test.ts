import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { correctionStateHash, GENESIS_EVENT_HASH } from "./reducer.ts";
import { correctionStoreDir, readCorrectionEvidence, readCorrectionState } from "./store.ts";
import type { CorrectionEvent, CorrectionEvidence, CorrectionState } from "./types.ts";

function sha256(...values: string[]): string {
  return createHash("sha256").update(values.join("\0")).digest("hex");
}

function canonical(value: string): string {
  return value.toLocaleLowerCase("en-US").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function localCandidateKey(ontology: string, scope: string, projectId: string, topic: string, statement: string): string {
  return sha256(ontology, scope, projectId, canonical(topic), canonical(statement));
}

function localEvidenceId(sessionId: string, source: CorrectionEvidence["source"], candidateKey: string, verified: boolean, outcome: CorrectionEvidence["outcome"] = "accepted"): string {
  return sha256(sessionId, "", source, candidateKey, String(verified), outcome, "", "");
}

function writeStalePromotedCheckpoint(source: CorrectionEvidence["source"], verified: boolean): { home: string; evidenceId: string } {
  const home = mkdtempSync(join(tmpdir(), "taste-stale-checkpoint-"));
  const dir = correctionStoreDir(home);
  mkdirSync(dir, { recursive: true });
  const observedAt = 1_700_000_000_000;
  const topic = "verification";
  const statement = "Prefer verification before completion claims.";
  const sessionId = "session-1";
  const candidateId = localCandidateKey("preference", "personal", "", topic, statement);
  const evidenceId = localEvidenceId(sessionId, source, candidateId, verified);
  const evidence: CorrectionEvidence = {
    id: evidenceId,
    candidateKey: candidateId,
    source,
    ontology: "preference",
    scope: "personal",
    topic,
    statement,
    sessionId,
    verified,
    outcome: "accepted",
    observedAt,
  };
  const event: CorrectionEvent = { kind: "evidence", evidence };
  const hash = createHash("sha256")
    .update(`1\0${GENESIS_EVENT_HASH}\0${JSON.stringify(event)}`)
    .digest("hex");
  const frame = { version: 1, seq: 1, prevHash: GENESIS_EVENT_HASH, hash, event };
  const line = `${JSON.stringify(frame)}\n`;
  const state: CorrectionState = {
    version: 3,
    lastEventOffset: Buffer.byteLength(line),
    eventCount: 1,
    lastEventHash: hash,
    stateHash: "",
    candidates: [{
      id: candidateId,
      ontology: "preference",
      scope: "personal",
      status: "promoted",
      confidence: 0.95,
      evidenceIds: [evidence.id],
      sessionIds: [sessionId],
      projectIds: [],
      createdAt: observedAt,
      updatedAt: observedAt,
      lastObservedAt: observedAt,
      reinforcementCount: 1,
      contradictionCount: 0,
      topic: evidence.topic,
      statement: evidence.statement,
    }],
    candidateIndex: { [candidateId]: 0 },
    evidenceIndex: { [evidence.id]: { candidateId, evidence } },
    aggregates: [],
  };
  state.stateHash = correctionStateHash(state);
  writeFileSync(join(dir, "evidence.jsonl"), line);
  writeFileSync(join(dir, "state.json"), `${JSON.stringify(state, null, 2)}\n`);
  return { home, evidenceId };
}

function writeStaleGlobalModelReportedCheckpoint(): string {
  const home = mkdtempSync(join(tmpdir(), "taste-stale-global-checkpoint-"));
  const dir = correctionStoreDir(home);
  mkdirSync(dir, { recursive: true });
  const candidateId = "global:verify-before-claim";
  const observedAt = 1_700_000_000_000;
  const evidence = Array.from({ length: 3 }, (_, index): CorrectionEvidence => {
    const i = index + 1;
    return {
      id: sha256(`model-global-${i}`),
      candidateKey: candidateId,
      source: "model_reported",
      ontology: "rule",
      scope: "global",
      behaviorCode: "verify-before-claim",
      projectDigest: sha256(`project-${i}`),
      sessionDigest: sha256(`session-${i}`),
      verified: true,
      outcome: "accepted",
      observedAt: observedAt + i,
    };
  });
  let previousHash = GENESIS_EVENT_HASH;
  let lastEventOffset = 0;
  const lines: string[] = [];
  for (let index = 0; index < evidence.length; index++) {
    const event: CorrectionEvent = { kind: "evidence", evidence: evidence[index]! };
    const seq = index + 1;
    const hash = createHash("sha256")
      .update(`${seq}\0${previousHash}\0${JSON.stringify(event)}`)
      .digest("hex");
    const line = `${JSON.stringify({ version: 1, seq, prevHash: previousHash, hash, event })}\n`;
    lines.push(line);
    lastEventOffset += Buffer.byteLength(line);
    previousHash = hash;
  }
  const state: CorrectionState = {
    version: 3,
    lastEventOffset,
    eventCount: evidence.length,
    lastEventHash: previousHash,
    stateHash: "",
    candidates: [{
      id: candidateId,
      ontology: "rule",
      scope: "global",
      behaviorCode: "verify-before-claim",
      status: "promoted",
      confidence: 0.99,
      evidenceIds: evidence.map((item) => item.id),
      sessionIds: evidence.map((item) => item.sessionDigest!),
      projectIds: evidence.map((item) => item.projectDigest!),
      createdAt: observedAt + 1,
      updatedAt: observedAt + 3,
      lastObservedAt: observedAt + 3,
    }],
    candidateIndex: { [candidateId]: 0 },
    evidenceIndex: Object.fromEntries(evidence.map((item) => [item.id, { candidateId, evidence: item }])),
    aggregates: [{
      behaviorCode: "verify-before-claim",
      acceptedCount: 3,
      failedCount: 0,
      rejectedCount: 0,
      distinctProjectCount: 3,
      distinctSessionCount: 3,
    }],
  };
  state.stateHash = correctionStateHash(state);
  writeFileSync(join(dir, "evidence.jsonl"), lines.join(""));
  writeFileSync(join(dir, "state.json"), `${JSON.stringify(state, null, 2)}\n`);
  return home;
}

describe("adaptive checkpoint authority", () => {
  test("rebuilds stale adaptive-inference promotion from authoritative events", () => {
    const { home, evidenceId } = writeStalePromotedCheckpoint("adaptive_inference", false);
    const state = readCorrectionState({ home });
    expect(state.candidates).toHaveLength(1);
    expect(state.candidates[0]?.status).toBe("candidate");
    expect(state.evidenceIndex[evidenceId]?.evidence.verified).toBe(false);
  });

  test("rebuilds stale model-reported promotion under current reducer semantics", () => {
    const { home, evidenceId } = writeStalePromotedCheckpoint("model_reported", true);
    const state = readCorrectionState({ home });
    expect(state.candidates).toHaveLength(1);
    expect(state.candidates[0]?.status).toBe("candidate");
    expect(state.evidenceIndex[evidenceId]?.evidence.source).toBe("model_reported");
  });

  test("rebuilds stale global model-reported promotion under current reducer semantics", () => {
    const home = writeStaleGlobalModelReportedCheckpoint();
    const state = readCorrectionState({ home });
    expect(state.candidates).toHaveLength(1);
    expect(state.candidates[0]?.status).toBe("candidate");
    expect(state.candidates[0]?.projectIds).toEqual([]);
    expect(state.candidates[0]?.sessionIds).toEqual([]);
    expect(state.aggregates[0]?.acceptedCount).toBe(0);
  });

  test("replays event logs larger than one bounded read window", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-large-event-log-"));
    const dir = correctionStoreDir(home);
    mkdirSync(dir, { recursive: true });
    const count = 1_100;
    const topic = "t".repeat(100);
    const statement = "s".repeat(500);
    const candidateKey = localCandidateKey("preference", "personal", "", topic, statement);
    const lines: string[] = [];
    let previousHash = GENESIS_EVENT_HASH;

    for (let index = 0; index < count; index++) {
      const sessionId = `session-${"x".repeat(180)}-${index}`;
      const evidence: CorrectionEvidence = {
        id: localEvidenceId(sessionId, "model_reported", candidateKey, true),
        candidateKey,
        source: "model_reported",
        ontology: "preference",
        scope: "personal",
        topic,
        statement,
        sessionId,
        verified: true,
        outcome: "accepted",
        observedAt: 1_700_000_000_000 + index,
      };
      const event: CorrectionEvent = { kind: "evidence", evidence };
      const seq = index + 1;
      const hash = createHash("sha256")
        .update(`${seq}\0${previousHash}\0${JSON.stringify(event)}`)
        .digest("hex");
      lines.push(`${JSON.stringify({ version: 1, seq, prevHash: previousHash, hash, event })}\n`);
      previousHash = hash;
    }

    const log = lines.join("");
    expect(Buffer.byteLength(log)).toBeGreaterThan(1_000_001);
    writeFileSync(join(dir, "evidence.jsonl"), log);

    const state = readCorrectionState({ home });
    expect(state.eventCount).toBe(count);
    expect(Object.keys(state.evidenceIndex)).toHaveLength(count);
    expect(readCorrectionEvidence({ home })).toHaveLength(count);
  });
});