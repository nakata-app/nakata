import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CorrectionCompiler } from "./compiler.ts";
import { correctionStateHash } from "./reducer.ts";
import { correctionStoreDir, readCorrectionState, updateCorrectionStore } from "./store.ts";
import type { CorrectionEvidence, CorrectionState } from "./types.ts";

function writeCheckpoint(home: string, state: CorrectionState): void {
  state.stateHash = correctionStateHash(state);
  writeFileSync(join(correctionStoreDir(home), "state.json"), `${JSON.stringify(state, null, 2)}\n`);
}

function globalEvidence(id: string): CorrectionEvidence {
  return {
    id,
    candidateKey: "global:verify-before-claim",
    source: "verified_behavior",
    ontology: "rule",
    scope: "global",
    behaviorCode: "verify-before-claim",
    projectDigest: "2".repeat(64),
    sessionDigest: "3".repeat(64),
    verified: true,
    outcome: "accepted",
    observedAt: 1_700_000_000_000,
  };
}

describe("derived checkpoint integrity", () => {
  test("rebuilds self-hashed global aggregate counter tampering from authoritative events", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-derived-aggregate-"));
    try {
      updateCorrectionStore({ home }, () => ({
        result: undefined,
        event: { kind: "evidence", evidence: globalEvidence("1".repeat(64)) },
      }));
      const path = join(correctionStoreDir(home), "state.json");
      const original = JSON.parse(readFileSync(path, "utf8")) as CorrectionState;
      const tampered = structuredClone(original);
      tampered.aggregates[0]!.failedCount = 9;
      tampered.aggregates[0]!.rejectedCount = 7;
      writeCheckpoint(home, tampered);

      const recovered = readCorrectionState({ home });
      expect(recovered.aggregates).toEqual(original.aggregates);
      expect(recovered.candidates).toEqual(original.candidates);
      expect(recovered.eventCount).toBe(original.eventCount);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("rebuilds a self-hashed supersession pointer that leaves the conflict graph", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-derived-supersession-"));
    let now = 1_700_000_000_000;
    try {
      const compiler = new CorrectionCompiler({ home, now: () => now++ });
      compiler.observe({
        sessionId: "supersession-session-1",
        source: "explicit_correction",
        ontology: "preference",
        scope: "personal",
        topic: "response detail",
        statement: "Prefer concise responses.",
        conflictKey: "response-detail",
        polarity: "concise",
        verified: true,
        outcome: "accepted",
      });
      compiler.observe({
        sessionId: "supersession-session-2",
        source: "explicit_correction",
        ontology: "preference",
        scope: "personal",
        topic: "response detail",
        statement: "Prefer detailed responses.",
        conflictKey: "response-detail",
        polarity: "detailed",
        verified: true,
        outcome: "accepted",
      });

      const path = join(correctionStoreDir(home), "state.json");
      const original = JSON.parse(readFileSync(path, "utf8")) as CorrectionState;
      const superseded = original.candidates.find((candidate) => candidate.status === "superseded");
      expect(superseded?.supersededBy).toBeTruthy();

      const tampered = structuredClone(original);
      const tamperedSuperseded = tampered.candidates.find((candidate) => candidate.status === "superseded")!;
      tamperedSuperseded.supersededBy = "f".repeat(64);
      writeCheckpoint(home, tampered);

      const recovered = readCorrectionState({ home });
      expect(recovered.candidates).toEqual(original.candidates);
      expect(recovered.eventCount).toBe(original.eventCount);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
