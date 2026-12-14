import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { correctionStateHash, GENESIS_EVENT_HASH } from "./reducer.ts";
import { correctionStoreDir, readCorrectionEvidence, readCorrectionState } from "./store.ts";
import type { CorrectionEvidence, CorrectionState } from "./types.ts";

function hash(...values: string[]): string {
  return createHash("sha256").update(values.join("\0")).digest("hex");
}

function canonical(value: string): string {
  return value.toLocaleLowerCase("en-US").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

test("state-only evidence cannot bypass the authoritative event log", () => {
  const home = mkdtempSync(join(tmpdir(), "taste-unlogged-checkpoint-"));
  try {
    const dir = correctionStoreDir(home);
    mkdirSync(dir, { recursive: true });
    const topic = "verification";
    const statement = "Prefer authoritative evidence logs.";
    const sessionId = "unlogged-session-1";
    const candidateKey = hash("preference", "personal", "", canonical(topic), canonical(statement));
    const evidenceId = hash(sessionId, "", "explicit_correction", candidateKey, "true", "accepted", "", "");
    const observedAt = 1_700_000_000_000;
    const evidence: CorrectionEvidence = {
      id: evidenceId,
      candidateKey,
      source: "explicit_correction",
      ontology: "preference",
      scope: "personal",
      topic,
      statement,
      sessionId,
      verified: true,
      outcome: "accepted",
      observedAt,
    };
    const state: CorrectionState = {
      version: 3,
      lastEventOffset: 0,
      eventCount: 0,
      lastEventHash: GENESIS_EVENT_HASH,
      stateHash: "",
      candidates: [{
        id: candidateKey,
        ontology: "preference",
        scope: "personal",
        topic,
        statement,
        status: "promoted",
        confidence: 1,
        evidenceIds: [evidenceId],
        sessionIds: [sessionId],
        projectIds: [],
        createdAt: observedAt,
        updatedAt: observedAt,
        lastObservedAt: observedAt,
        reinforcementCount: 1,
        contradictionCount: 0,
      }],
      candidateIndex: { [candidateKey]: 0 },
      evidenceIndex: { [evidenceId]: { candidateId: candidateKey, evidence } },
      aggregates: [],
    };
    state.stateHash = correctionStateHash(state);
    writeFileSync(join(dir, "state.json"), `${JSON.stringify(state, null, 2)}\n`);

    const recovered = readCorrectionState({ home });
    expect(recovered.eventCount).toBe(0);
    expect(recovered.candidates).toEqual([]);
    expect(recovered.evidenceIndex).toEqual({});
    expect(readCorrectionEvidence({ home })).toEqual([]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
