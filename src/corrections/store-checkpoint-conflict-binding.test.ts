import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { correctionStateHash, GENESIS_EVENT_HASH } from "./reducer.ts";
import { correctionStoreDir, readCorrectionState } from "./store.ts";
import type { CorrectionEvent, CorrectionEvidence, CorrectionState } from "./types.ts";

function canonical(value: string): string {
  return value.toLocaleLowerCase("en-US").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function candidateKey(topic: string, statement: string): string {
  return createHash("sha256").update([
    "preference",
    "personal",
    "",
    canonical(topic),
    canonical(statement),
  ].join("\0")).digest("hex");
}

function evidenceId(sessionId: string, candidateId: string): string {
  return createHash("sha256").update([
    sessionId,
    "",
    "explicit_correction",
    candidateId,
    "true",
    "accepted",
    "",
    "",
  ].join("\0")).digest("hex");
}

test("rebuilds a checkpoint that injects conflict metadata absent from authoritative evidence", () => {
  const home = mkdtempSync(join(tmpdir(), "taste-checkpoint-conflict-binding-"));
  try {
    const dir = correctionStoreDir(home);
    mkdirSync(dir, { recursive: true });
    const observedAt = 1_700_000_000_000;
    const topic = "verification";
    const statement = "Prefer deterministic verification.";
    const id = candidateKey(topic, statement);
    const sessionId = "conflict-binding-session-1";
    const evidence: CorrectionEvidence = {
      id: evidenceId(sessionId, id),
      candidateKey: id,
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
    const event: CorrectionEvent = { kind: "evidence", evidence };
    const hash = createHash("sha256")
      .update(`1\0${GENESIS_EVENT_HASH}\0${JSON.stringify(event)}`)
      .digest("hex");
    const line = `${JSON.stringify({ version: 1, seq: 1, prevHash: GENESIS_EVENT_HASH, hash, event })}\n`;
    writeFileSync(join(dir, "evidence.jsonl"), line);

    const checkpoint: CorrectionState = {
      version: 3,
      lastEventOffset: Buffer.byteLength(line),
      eventCount: 1,
      lastEventHash: hash,
      stateHash: "",
      candidates: [{
        id,
        ontology: "preference",
        scope: "personal",
        status: "promoted",
        confidence: 1,
        evidenceIds: [evidence.id],
        sessionIds: [sessionId],
        projectIds: [],
        createdAt: observedAt,
        updatedAt: observedAt,
        lastObservedAt: observedAt,
        reinforcementCount: 1,
        contradictionCount: 0,
        topic,
        statement,
        conflictKey: "forged-conflict",
        polarity: "positive",
      }],
      candidateIndex: { [id]: 0 },
      evidenceIndex: { [evidence.id]: { candidateId: id, evidence } },
      aggregates: [],
    };
    checkpoint.stateHash = correctionStateHash(checkpoint);
    writeFileSync(join(dir, "state.json"), `${JSON.stringify(checkpoint, null, 2)}\n`);

    const state = readCorrectionState({ home });
    expect(state.candidates).toHaveLength(1);
    expect(state.candidates[0]?.id).toBe(id);
    expect(state.candidates[0]?.conflictKey).toBeUndefined();
    expect(state.candidates[0]?.polarity).toBeUndefined();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
