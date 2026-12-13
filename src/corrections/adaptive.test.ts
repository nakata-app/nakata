import { describe, expect, test } from "bun:test";
import { adaptiveCandidateToEvidence, isMeaningfulTasteTurn, parseAdaptiveTasteCandidates } from "./adaptive.ts";

describe("adaptive taste boundary", () => {
  test("rejects malformed learner output instead of mutating state", () => {
    expect(parseAdaptiveTasteCandidates({ statement: "prefer small patches" })).toEqual([]);
    expect(parseAdaptiveTasteCandidates([{ statement: "prefer small patches", category: "unknown", scope: "personal", confidence: 2 }])).toEqual([]);
  });

  test("accepts a bounded structured candidate", () => {
    const parsed = parseAdaptiveTasteCandidates([{
      statement: "Prefer minimal patches over broad rewrites",
      category: "refactoring",
      scope: "project",
      confidence: 0.82,
      source: "live_conversation",
      references: [{ source: "live_conversation", ref: "session:turn-12" }],
      supportingEvidence: ["user rejected a broad rewrite"],
      conflictingEvidence: [],
      projectId: "svelka",
      observedAt: 123,
      learnerVersion: "1",
      schemaVersion: 1,
    }]);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.statement).toBe("Prefer minimal patches over broad rewrites");
    expect(parsed[0]?.projectId).toBe("svelka");
  });

  test("rejects references whose provenance differs from the candidate source", () => {
    const parsed = parseAdaptiveTasteCandidates([{
      statement: "Prefer minimal patches over broad rewrites",
      category: "refactoring",
      scope: "project",
      confidence: 0.82,
      source: "git_history",
      references: [{ source: "live_conversation", ref: "session:turn-12" }],
      supportingEvidence: ["small commits"],
      conflictingEvidence: [],
      projectId: "svelka",
      observedAt: 123,
      learnerVersion: "1",
      schemaVersion: 1,
    }]);
    expect(parsed).toEqual([]);
  });

  test("trivial turns do not trigger learning", () => {
    expect(isMeaningfulTasteTurn("hello")).toBe(false);
    expect(isMeaningfulTasteTurn("tamam")).toBe(false);
    expect(isMeaningfulTasteTurn("Please investigate the root cause before changing the architecture.")).toBe(true);
  });

  test("large turns take the meaningful fast path before full normalization", () => {
    expect(isMeaningfulTasteTurn("x".repeat(4_097))).toBe(true);
  });

  test("learner candidates become unverified evidence only", () => {
    const [candidate] = parseAdaptiveTasteCandidates([{
      statement: "Verify before claiming completion",
      category: "verification",
      scope: "personal",
      confidence: 0.99,
      source: "historical_session",
      references: [{ source: "historical_session", ref: "session:42" }],
      supportingEvidence: ["repeated completion corrections"],
      conflictingEvidence: [],
      observedAt: 123,
      learnerVersion: "1",
      schemaVersion: 1,
    }]);
    const evidence = adaptiveCandidateToEvidence(candidate!, "session-42");
    expect(evidence.source).toBe("adaptive_inference");
    expect(evidence.verified).toBe(false);
    expect(evidence.outcome).toBe("accepted");
  });
});
