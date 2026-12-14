import { describe, expect, test } from "bun:test";
import { emptyCorrectionState, reduceCorrectionEvent } from "./reducer.ts";
import type { CorrectionEvidence } from "./types.ts";
function e(id: string, source: CorrectionEvidence["source"], sessionId: string, observedAt: number): CorrectionEvidence { return { id, candidateKey: "same", source, ontology: "preference", scope: "personal", verified: source === "explicit_correction", outcome: "accepted", observedAt, topic: "verification", statement: "Verify before completion", sessionId }; }
function verifiedBehavior(id: string, sessionId: string, observedAt: number): CorrectionEvidence { return { ...e(id, "verified_behavior", sessionId, observedAt), verified: true }; }
function globalEvidence(id: string, source: CorrectionEvidence["source"], projectDigest: string, sessionDigest: string, observedAt: number): CorrectionEvidence { return { id, candidateKey: "global:verify-before-claim", source, ontology: "rule", scope: "global", behaviorCode: "verify-before-claim", projectDigest, sessionDigest, verified: true, outcome: "accepted", observedAt }; }
describe("adaptive reducer", () => {
 test("repeated inference remains candidate", () => { const state = emptyCorrectionState(); reduceCorrectionEvent(state, { kind: "evidence", evidence: e("1", "adaptive_inference", "s1", 1) }); reduceCorrectionEvent(state, { kind: "evidence", evidence: e("2", "adaptive_inference", "s2", 2) }); expect(state.candidates[0]?.status).toBe("candidate"); expect(state.candidates[0]?.reinforcementCount).toBe(2); });
 test("inferred contradiction cannot gain confidence merely by adding a new session", () => {
  const state = emptyCorrectionState();
  reduceCorrectionEvent(state, { kind: "evidence", evidence: e("support", "adaptive_inference", "support-session", 1) });
  const supported = state.candidates[0]!.confidence;
  reduceCorrectionEvent(state, { kind: "evidence", evidence: { ...e("conflict-1", "adaptive_inference", "conflict-session-1", 2), outcome: "rejected" } });
  const afterOneConflict = state.candidates[0]!.confidence;
  reduceCorrectionEvent(state, { kind: "evidence", evidence: { ...e("conflict-2", "adaptive_inference", "conflict-session-2", 3), outcome: "rejected" } });
  const afterTwoConflicts = state.candidates[0]!.confidence;
  expect(afterOneConflict).toBeLessThan(supported);
  expect(afterTwoConflicts).toBeLessThanOrEqual(afterOneConflict);
  expect(state.candidates[0]?.status).toBe("candidate");
  expect(state.candidates[0]?.contradictionCount).toBe(2);
 });
 test("new explicit correction promotes the same learned preference", () => { const state = emptyCorrectionState(); reduceCorrectionEvent(state, { kind: "evidence", evidence: e("1", "adaptive_inference", "s1", 1) }); reduceCorrectionEvent(state, { kind: "evidence", evidence: e("2", "explicit_correction", "s2", 2) }); expect(state.candidates[0]?.status).toBe("promoted"); expect(state.candidates[0]?.confidence).toBe(1); });
 test("inferred sessions do not satisfy verified-behavior promotion quorum", () => {
  const state = emptyCorrectionState();
  reduceCorrectionEvent(state, { kind: "evidence", evidence: e("1", "adaptive_inference", "inferred-session", 1) });
  reduceCorrectionEvent(state, { kind: "evidence", evidence: verifiedBehavior("2", "verified-session-1", 2) });
  expect(state.candidates[0]?.status).toBe("candidate");
  reduceCorrectionEvent(state, { kind: "evidence", evidence: verifiedBehavior("3", "verified-session-2", 3) });
  expect(state.candidates[0]?.status).toBe("promoted");
 });
 test("model-reported sessions do not satisfy verified-behavior promotion quorum", () => {
  const state = emptyCorrectionState();
  reduceCorrectionEvent(state, { kind: "evidence", evidence: { ...e("1", "model_reported", "model-session", 1), verified: true } });
  reduceCorrectionEvent(state, { kind: "evidence", evidence: verifiedBehavior("2", "verified-session-1", 2) });
  expect(state.candidates[0]?.status).toBe("candidate");
 });
 test("explicit promotion remains active when later verified behavior reinforces it", () => {
  const state = emptyCorrectionState();
  reduceCorrectionEvent(state, { kind: "evidence", evidence: e("explicit", "explicit_correction", "explicit-session", 1) });
  expect(state.candidates[0]?.status).toBe("promoted");
  reduceCorrectionEvent(state, { kind: "evidence", evidence: verifiedBehavior("verified", "verified-session", 2) });
  expect(state.candidates[0]?.status).toBe("promoted");
  expect(state.candidates[0]?.confidence).toBe(1);
 });
 test("inferred global evidence cannot satisfy project/session promotion quorum even if marked verified", () => {
  const state = emptyCorrectionState();
  for (let i = 1; i <= 3; i++) reduceCorrectionEvent(state, { kind: "evidence", evidence: globalEvidence(`inferred-${i}`, "adaptive_inference", `p${i}`, `s${i}`, i) });
  expect(state.candidates[0]?.status).toBe("candidate");
  expect(state.candidates[0]?.projectIds).toEqual([]);
  expect(state.candidates[0]?.sessionIds).toEqual([]);
  expect(state.aggregates[0]?.acceptedCount).toBe(0);
 });
 test("model-reported global evidence cannot satisfy project/session promotion quorum", () => {
  const state = emptyCorrectionState();
  for (let i = 1; i <= 3; i++) reduceCorrectionEvent(state, { kind: "evidence", evidence: globalEvidence(`model-${i}`, "model_reported", `p${i}`, `s${i}`, i) });
  expect(state.candidates[0]?.status).toBe("candidate");
  expect(state.candidates[0]?.projectIds).toEqual([]);
  expect(state.candidates[0]?.sessionIds).toEqual([]);
  expect(state.aggregates[0]?.acceptedCount).toBe(0);
 });
});
