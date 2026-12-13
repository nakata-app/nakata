import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adaptiveCandidateToEvidence, type AdaptiveTasteCandidate } from "./adaptive.ts";
import { CorrectionCompiler } from "./compiler.ts";
import { readCorrectionState } from "./store.ts";

describe("adaptive evidence integration", () => {
  test("converted inference compiles and persists as candidate-only evidence", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-adaptive-evidence-"));
    const candidate: AdaptiveTasteCandidate = {
      statement: "Prefer small, reviewable diffs.",
      category: "workflow",
      scope: "personal",
      confidence: 0.8,
      source: "live_conversation",
      references: [{ source: "live_conversation", ref: "turn:s1" }],
      supportingEvidence: ["Repeated request for small changes."],
      conflictingEvidence: [],
      observedAt: 1_700_000_000_000,
      learnerVersion: "1",
      schemaVersion: 1,
    };

    const input = adaptiveCandidateToEvidence(candidate, "session-1");
    expect(input.conflictKey).toBeUndefined();
    expect(input.polarity).toBeUndefined();

    const result = new CorrectionCompiler({ home }).observe(input);
    expect(result.evidenceCreated).toBe(true);
    expect(result.evidence.source).toBe("adaptive_inference");
    expect(result.candidate?.status).toBe("candidate");

    const state = readCorrectionState({ home });
    expect(state.candidates).toHaveLength(1);
    expect(state.candidates[0]?.status).toBe("candidate");
  });
});
