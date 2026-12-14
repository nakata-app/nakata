import { describe, expect, test } from "bun:test";
import { normalizeProposalPayload } from "./chatgpt-proposer.ts";

const base = { architecture: "Bounded proposal validation", mechanism: "Validate schema and scope" };

describe("Harness² ChatGPT proposal contract", () => {
  test("preserves arrays of strings", () => {
    expect(normalizeProposalPayload({ ...base, files: ["a.ts", "b.ts"], expectedEffects: ["safer"], risks: ["latency"] })).toEqual({
      ...base, files: ["a.ts", "b.ts"], expectedEffects: ["safer"], risks: ["latency"],
    });
  });

  test("normalizes single strings to one-item arrays", () => {
    expect(normalizeProposalPayload({ ...base, files: "a.ts", expectedEffects: "safer", risks: "latency" })).toEqual({
      ...base, files: ["a.ts"], expectedEffects: ["safer"], risks: ["latency"],
    });
  });

  test("rejects missing fields and non-string array members", () => {
    expect(() => normalizeProposalPayload({ ...base, files: ["a.ts", 4], expectedEffects: [], risks: [] })).toThrow("Invalid Harness² proposal schema");
    expect(() => normalizeProposalPayload({ ...base, files: [], expectedEffects: [], risks: null })).toThrow("Invalid Harness² proposal schema");
    expect(() => normalizeProposalPayload(null)).toThrow("Invalid Harness² proposal schema");
  });
});
