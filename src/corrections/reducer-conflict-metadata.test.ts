import { describe, expect, test } from "bun:test";
import { emptyCorrectionState, reduceCorrectionEvent } from "./reducer.ts";
import type { CorrectionEvidence } from "./types.ts";

function evidence(id: string, sessionId: string, conflictKey: string, polarity: string): CorrectionEvidence {
  return {
    id,
    candidateKey: "candidate-1",
    source: "explicit_correction",
    ontology: "preference",
    scope: "personal",
    topic: "verification",
    statement: "Prefer deterministic verification before completion claims.",
    sessionId,
    conflictKey,
    polarity,
    verified: true,
    outcome: "accepted",
    observedAt: 1_700_000_000_000,
  };
}

describe("reducer conflict metadata binding", () => {
  test("rejects a different conflict pair before mutating an existing candidate", () => {
    const state = emptyCorrectionState();
    const first = evidence("evidence-1", "session-1", "response-length", "short");
    reduceCorrectionEvent(state, { kind: "evidence", evidence: first });

    const before = JSON.stringify(state);
    const second = evidence("evidence-2", "session-2", "response-tone", "formal");
    expect(() => reduceCorrectionEvent(state, { kind: "evidence", evidence: second }))
      .toThrow("correction evidence conflict metadata mismatch");

    expect(JSON.stringify(state)).toBe(before);
    expect(state.candidates[0]?.evidenceIds).toEqual(["evidence-1"]);
    expect(state.evidenceIndex["evidence-2"]).toBeUndefined();
  });

  test("accepts later evidence that repeats the same conflict pair", () => {
    const state = emptyCorrectionState();
    reduceCorrectionEvent(state, { kind: "evidence", evidence: evidence("evidence-1", "session-1", "response-length", "short") });
    reduceCorrectionEvent(state, { kind: "evidence", evidence: evidence("evidence-2", "session-2", "response-length", "short") });

    expect(state.candidates[0]?.evidenceIds).toEqual(["evidence-1", "evidence-2"]);
    expect(state.candidates[0]?.conflictKey).toBe("response-length");
    expect(state.candidates[0]?.polarity).toBe("short");
  });
});
