import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { correctionStateHash, GENESIS_EVENT_HASH } from "./reducer.ts";
import { correctionStoreDir, readCorrectionState } from "./store.ts";
import type { CorrectionEvent, CorrectionEvidence, CorrectionState } from "./types.ts";

function hash(...values: string[]): string {
  return createHash("sha256").update(values.join("\0")).digest("hex");
}

function canonical(value: string): string {
  return value.toLocaleLowerCase("en-US").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function localCandidateKey(topic: string, statement: string): string {
  return hash("preference", "personal", "", canonical(topic), canonical(statement));
}

function authoritativeFixture(): { home: string; line: string; hash: string; evidence: CorrectionEvidence & { candidateKey: string } } {
  const home = mkdtempSync(join(tmpdir(), "taste-checkpoint-validation-"));
  const dir = correctionStoreDir(home);
  mkdirSync(dir, { recursive: true });
  const topic = "verification";
  const statement = "Prefer deterministic verification.";
  const sessionId = "checkpoint-session-1";
  const candidateKey = localCandidateKey(topic, statement);
  const evidence: CorrectionEvidence & { candidateKey: string } = {
    id: hash(sessionId, "", "explicit_correction", candidateKey, "true", "accepted", "", ""),
    candidateKey,
    source: "explicit_correction",
    ontology: "preference",
    scope: "personal",
    topic,
    statement,
    sessionId,
    verified: true,
    outcome: "accepted",
    observedAt: 1_700_000_000_000,
  };
  const event: CorrectionEvent = { kind: "evidence", evidence };
  const frameHash = createHash("sha256")
    .update(`1\0${GENESIS_EVENT_HASH}\0${JSON.stringify(event)}`)
    .digest("hex");
  const line = `${JSON.stringify({ version: 1, seq: 1, prevHash: GENESIS_EVENT_HASH, hash: frameHash, event })}\n`;
  writeFileSync(join(dir, "evidence.jsonl"), line);
  return { home, line, hash: frameHash, evidence };
}

function writeCheckpoint(home: string, raw: Record<string, unknown>): void {
  const state = raw as unknown as CorrectionState;
  state.stateHash = correctionStateHash(state);
  writeFileSync(join(correctionStoreDir(home), "state.json"), `${JSON.stringify(state, null, 2)}\n`);
}

describe("checkpoint validation recovery", () => {
  test("negative checkpoint offsets are rejected before bounded frame reads", () => {
    const { home, evidence } = authoritativeFixture();
    try {
      writeCheckpoint(home, {
        version: 3,
        lastEventOffset: -1,
        eventCount: 0,
        lastEventHash: GENESIS_EVENT_HASH,
        stateHash: "",
        candidates: [],
        candidateIndex: {},
        evidenceIndex: {},
        aggregates: [],
      });

      const state = readCorrectionState({ home });
      expect(state.eventCount).toBe(1);
      expect(state.evidenceIndex[evidence.id]?.evidence).toEqual(evidence);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("malformed evidence-index entries trigger log rebuild instead of validator exceptions", () => {
    const { home, line, hash: frameHash, evidence } = authoritativeFixture();
    try {
      writeCheckpoint(home, {
        version: 3,
        lastEventOffset: Buffer.byteLength(line),
        eventCount: 1,
        lastEventHash: frameHash,
        stateHash: "",
        candidates: [],
        candidateIndex: {},
        evidenceIndex: { broken: {} },
        aggregates: [],
      });

      const state = readCorrectionState({ home });
      expect(state.eventCount).toBe(1);
      expect(state.evidenceIndex[evidence.id]?.evidence).toEqual(evidence);
      expect(state.candidates[0]?.status).toBe("promoted");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("rebuilds a checkpoint that binds evidence to the wrong candidate", () => {
    const { home, line, hash: frameHash, evidence } = authoritativeFixture();
    const forgedCandidateId = "forged-checkpoint-candidate";
    try {
      writeCheckpoint(home, {
        version: 3,
        lastEventOffset: Buffer.byteLength(line),
        eventCount: 1,
        lastEventHash: frameHash,
        stateHash: "",
        candidates: [{
          id: forgedCandidateId,
          ontology: "preference",
          scope: "personal",
          status: "promoted",
          confidence: 1,
          evidenceIds: [evidence.id],
          sessionIds: [evidence.sessionId!],
          projectIds: [],
          createdAt: evidence.observedAt,
          updatedAt: evidence.observedAt,
          lastObservedAt: evidence.observedAt,
          reinforcementCount: 1,
          contradictionCount: 0,
          topic: evidence.topic,
          statement: evidence.statement,
        }],
        candidateIndex: { [forgedCandidateId]: 0 },
        evidenceIndex: { [evidence.id]: { candidateId: forgedCandidateId, evidence } },
        aggregates: [],
      });

      const state = readCorrectionState({ home });
      expect(state.candidates).toHaveLength(1);
      expect(state.candidates[0]?.id).toBe(evidence.candidateKey);
      expect(state.evidenceIndex[evidence.id]?.candidateId).toBe(evidence.candidateKey);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
