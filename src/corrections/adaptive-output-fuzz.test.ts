import { describe, expect, test } from "bun:test";
import { parseAdaptiveTasteCandidates } from "./adaptive.ts";

function candidate(overrides: Record<string, unknown> = {}) {
 return {
  statement: "Prefer small reviewable changes",
  category: "workflow",
  scope: "personal",
  confidence: 0.8,
  source: "live_conversation",
  references: [{ source: "live_conversation", ref: "turn:1" }],
  supportingEvidence: ["repeated request"],
  conflictingEvidence: [],
  observedAt: 1,
  learnerVersion: "1",
  schemaVersion: 1,
  ...overrides,
 };
}

describe("adaptive output hardening", () => {
 test("rejects non arrays and invalid candidates", () => {
  expect(parseAdaptiveTasteCandidates(null)).toEqual([]);
  expect(parseAdaptiveTasteCandidates({})).toEqual([]);
  expect(parseAdaptiveTasteCandidates([null, 42, "x", {}])).toEqual([]);
 });
 test("rejects oversized statement and evidence fields", () => {
  const huge = "x".repeat(20_000);
  expect(parseAdaptiveTasteCandidates([candidate({ statement: huge })])).toEqual([]);
  expect(parseAdaptiveTasteCandidates([candidate({ supportingEvidence: [huge] })])).toEqual([]);
 });
 test("rejects incompatible schema, learner version, and unsupported global scope", () => {
  expect(parseAdaptiveTasteCandidates([candidate({ schemaVersion: 2 })])).toEqual([]);
  expect(parseAdaptiveTasteCandidates([candidate({ learnerVersion: "2" })])).toEqual([]);
  expect(parseAdaptiveTasteCandidates([candidate({ scope: "global" })])).toEqual([]);
 });
 test("rejects oversized reference collections instead of truncating them", () => {
  const references = Array.from({ length: 13 }, (_, i) => ({ source: "live_conversation", ref: `turn:${i}` }));
  expect(parseAdaptiveTasteCandidates([candidate({ references })])).toEqual([]);
 });
});
