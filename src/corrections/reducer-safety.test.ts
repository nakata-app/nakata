import { describe, expect, test } from "bun:test";
import { emptyCorrectionState, reduceCorrectionEvent } from "./reducer.ts";
import type { CorrectionEvidence } from "./types.ts";

function localEvidence(
  id: string,
  candidateKey: string,
  source: CorrectionEvidence["source"],
  sessionId: string,
  statement: string,
  polarity: string,
  observedAt: number,
): CorrectionEvidence {
  return {
    id,
    candidateKey,
    source,
    ontology: "preference",
    scope: "personal",
    topic: "response-length",
    statement,
    sessionId,
    conflictKey: "response-length",
    polarity,
    verified: true,
    outcome: "accepted",
    observedAt,
  };
}

function promoteConflictingPair() {
  const state = emptyCorrectionState();
  reduceCorrectionEvent(state, {
    kind: "evidence",
    evidence: localEvidence("concise-1", "concise", "explicit_correction", "s1", "keep responses concise", "concise", 1),
  });
  reduceCorrectionEvent(state, {
    kind: "evidence",
    evidence: localEvidence("detailed-1", "detailed", "explicit_correction", "s2", "give detailed responses", "detailed", 2),
  });
  return state;
}

describe("correction reducer safety parity", () => {
  test("global rule needs three independent verified projects and sessions", () => {
    const state = emptyCorrectionState();
    for (let i = 1; i <= 3; i++) {
      const evidence: CorrectionEvidence = {
        id: `e${i}`,
        candidateKey: "global:concise-response",
        source: "verified_behavior",
        ontology: "rule",
        scope: "global",
        behaviorCode: "concise-response",
        projectDigest: `p${i}`,
        sessionDigest: `s${i}`,
        verified: true,
        outcome: "accepted",
        observedAt: i,
      };
      reduceCorrectionEvent(state, { kind: "evidence", evidence });
    }
    expect(state.candidates[0]?.status).toBe("promoted");
  });

  test("rollback rejects an active candidate", () => {
    const state = emptyCorrectionState();
    const evidence: CorrectionEvidence = {
      id: "e",
      candidateKey: "x",
      source: "explicit_correction",
      ontology: "preference",
      scope: "personal",
      topic: "style",
      statement: "Prefer concise replies",
      sessionId: "s",
      verified: true,
      outcome: "accepted",
      observedAt: 1,
    };
    reduceCorrectionEvent(state, { kind: "evidence", evidence });
    reduceCorrectionEvent(state, { kind: "rollback", candidateId: "x", reason: "user rejected", observedAt: 2 });
    expect(state.candidates[0]?.status).toBe("rejected");
  });

  test("a conflicting explicit correction supersedes the previously promoted rule", () => {
    const state = promoteConflictingPair();
    const concise = state.candidates[state.candidateIndex.concise];
    const detailed = state.candidates[state.candidateIndex.detailed];
    expect(concise?.status).toBe("superseded");
    expect(concise?.supersededBy).toBe("detailed");
    expect(detailed?.status).toBe("promoted");
  });

  test("rolling back the active successor restores its direct predecessor", () => {
    const state = promoteConflictingPair();
    reduceCorrectionEvent(state, {
      kind: "rollback",
      candidateId: "detailed",
      reason: "user reverted preference",
      observedAt: 3,
    });
    const concise = state.candidates[state.candidateIndex.concise];
    const detailed = state.candidates[state.candidateIndex.detailed];
    expect(detailed?.status).toBe("rejected");
    expect(concise?.status).toBe("promoted");
    expect(concise?.supersededBy).toBeUndefined();
  });

  test("two later verified sessions can reactivate a superseded rule", () => {
    const state = promoteConflictingPair();
    reduceCorrectionEvent(state, {
      kind: "evidence",
      evidence: localEvidence("concise-2", "concise", "verified_behavior", "s3", "keep responses concise", "concise", 3),
    });
    expect(state.candidates[state.candidateIndex.concise]?.status).toBe("superseded");
    reduceCorrectionEvent(state, {
      kind: "evidence",
      evidence: localEvidence("concise-3", "concise", "verified_behavior", "s4", "keep responses concise", "concise", 4),
    });
    const concise = state.candidates[state.candidateIndex.concise];
    const detailed = state.candidates[state.candidateIndex.detailed];
    expect(concise?.status).toBe("promoted");
    expect(concise?.supersededBy).toBeUndefined();
    expect(detailed?.status).toBe("superseded");
    expect(detailed?.supersededBy).toBe("concise");
  });
});
