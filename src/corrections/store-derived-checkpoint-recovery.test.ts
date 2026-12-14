import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GENESIS_EVENT_HASH } from "./reducer.ts";
import { correctionStoreDir, readCorrectionEvidence, readCorrectionState } from "./store.ts";
import type { CorrectionEvent, CorrectionEvidence } from "./types.ts";

function hash(...values: string[]): string {
  return createHash("sha256").update(values.join("\0")).digest("hex");
}

function canonical(value: string): string {
  return value.toLocaleLowerCase("en-US").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function localCandidateKey(topic: string, statement: string): string {
  return hash("preference", "personal", "", canonical(topic), canonical(statement));
}

function fixture(checkpoint: string): { home: string; evidence: CorrectionEvidence & { candidateKey: string } } {
  const home = mkdtempSync(join(tmpdir(), "taste-derived-checkpoint-recovery-"));
  const dir = correctionStoreDir(home);
  mkdirSync(dir, { recursive: true });
  const topic = "verification";
  const statement = "Prefer verification before completion claims.";
  const sessionId = "recovery-session-1";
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
  writeFileSync(join(dir, "evidence.jsonl"), `${JSON.stringify({
    version: 1,
    seq: 1,
    prevHash: GENESIS_EVENT_HASH,
    hash: frameHash,
    event,
  })}\n`);
  writeFileSync(join(dir, "state.json"), checkpoint);
  return { home, evidence };
}

describe("derived correction checkpoint recovery", () => {
  for (const [name, checkpoint] of [
    ["malformed JSON", "{not-json"],
    ["schema-invalid JSON", JSON.stringify({ version: 3, candidates: "not-an-array" })],
  ] as const) {
    test(`rebuilds ${name} from the authoritative event log`, () => {
      const { home, evidence } = fixture(checkpoint);
      try {
        const state = readCorrectionState({ home });
        expect(state.eventCount).toBe(1);
        expect(state.evidenceIndex[evidence.id]?.evidence).toEqual(evidence);
        expect(state.candidates).toHaveLength(1);
        expect(state.candidates[0]?.id).toBe(evidence.candidateKey);
        expect(state.candidates[0]?.status).toBe("promoted");
        expect(readCorrectionEvidence({ home })).toEqual([evidence]);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });
  }
});
