import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { updateCorrectionStore } from "./store.ts";
import type { CorrectionEvidence, CorrectionState, DurabilityPoint } from "./types.ts";

const candidateId = "global:verify-before-claim";
const observedAt = 1_700_000_000_000;

function globalEvidence(id: string, projectDigest: string, sessionDigest: string, at: number): CorrectionEvidence {
  return {
    id,
    candidateKey: candidateId,
    source: "verified_behavior",
    ontology: "rule",
    scope: "global",
    behaviorCode: "verify-before-claim",
    projectDigest,
    sessionDigest,
    verified: true,
    outcome: "accepted",
    observedAt: at,
  };
}

function appendEvidence(home: string, evidence: CorrectionEvidence): void {
  updateCorrectionStore({ home }, () => ({
    result: undefined,
    event: { kind: "evidence", evidence },
  }));
}

function appendRollback(home: string, at: number): void {
  updateCorrectionStore({ home }, () => ({
    result: undefined,
    event: { kind: "rollback", candidateId, reason: "rejected by user", observedAt: at },
  }));
}

function readWithoutRewrite(home: string): CorrectionState {
  const durabilityPoints: DurabilityPoint[] = [];
  const state = updateCorrectionStore(
    { home, onDurabilityPoint: (point) => durabilityPoints.push(point) },
    (current) => ({ result: structuredClone(current) }),
  );
  expect(durabilityPoints).toEqual([]);
  return state;
}

describe("global rollback checkpoint validity", () => {
  test("does not rebuild a legitimate rejected checkpoint on a no-op store update", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-global-rollback-checkpoint-"));
    try {
      appendEvidence(home, globalEvidence("1".repeat(64), "2".repeat(64), "3".repeat(64), observedAt));
      appendRollback(home, observedAt + 1);

      const state = readWithoutRewrite(home);
      const candidate = state.candidates[state.candidateIndex[candidateId]!]!;
      expect(candidate.status).toBe("rejected");
      expect(candidate.projectIds).toEqual([]);
      expect(candidate.sessionIds).toEqual([]);
      expect(candidate.contradictionCount).toBe(1);
      expect(state.aggregates[0]?.distinctProjectCount).toBe(0);
      expect(state.aggregates[0]?.distinctSessionCount).toBe(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("accepts event-derived quorum metadata added after a global rejection", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-global-post-rollback-checkpoint-"));
    try {
      appendEvidence(home, globalEvidence("4".repeat(64), "5".repeat(64), "6".repeat(64), observedAt));
      appendRollback(home, observedAt + 1);
      appendEvidence(home, globalEvidence("7".repeat(64), "8".repeat(64), "9".repeat(64), observedAt + 2));

      const state = readWithoutRewrite(home);
      const candidate = state.candidates[state.candidateIndex[candidateId]!]!;
      expect(candidate.status).toBe("rejected");
      expect(candidate.projectIds).toEqual(["8".repeat(64)]);
      expect(candidate.sessionIds).toEqual(["9".repeat(64)]);
      expect(state.aggregates[0]?.distinctProjectCount).toBe(1);
      expect(state.aggregates[0]?.distinctSessionCount).toBe(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
