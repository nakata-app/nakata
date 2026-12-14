import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GENESIS_EVENT_HASH } from "./reducer.ts";
import { correctionStoreDir, readCorrectionState } from "./store.ts";
import type { CorrectionEvent, CorrectionEvidence } from "./types.ts";

function canonical(value: string): string {
  return value.toLocaleLowerCase("en-US").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function candidateKey(evidence: Pick<CorrectionEvidence, "ontology" | "scope" | "projectId" | "topic" | "statement">): string {
  return createHash("sha256").update([
    evidence.ontology,
    evidence.scope,
    evidence.scope === "project" ? evidence.projectId ?? "" : "",
    canonical(evidence.topic ?? ""),
    canonical(evidence.statement ?? ""),
  ].join("\0")).digest("hex");
}

function evidenceId(evidence: CorrectionEvidence): string {
  return createHash("sha256").update([
    evidence.sessionId ?? "",
    evidence.projectId ?? "",
    evidence.source,
    evidence.candidateKey ?? "",
    String(evidence.verified),
    evidence.outcome,
    evidence.conflictKey ?? "",
    evidence.polarity ?? "",
  ].join("\0")).digest("hex");
}

function writeFrame(overrides: Partial<CorrectionEvidence>): string {
  const home = mkdtempSync(join(tmpdir(), "taste-local-integrity-"));
  const dir = correctionStoreDir(home);
  mkdirSync(dir, { recursive: true });
  const base: CorrectionEvidence = {
    id: "",
    candidateKey: "",
    source: "explicit_correction",
    ontology: "preference",
    scope: "personal",
    topic: "verification",
    statement: "Prefer verification before completion claims.",
    sessionId: "session-1",
    verified: true,
    outcome: "accepted",
    observedAt: 1_700_000_000_000,
  };
  const evidence = { ...base, ...overrides } as CorrectionEvidence;
  if (!Object.prototype.hasOwnProperty.call(overrides, "candidateKey")) evidence.candidateKey = candidateKey(evidence);
  if (!Object.prototype.hasOwnProperty.call(overrides, "id")) evidence.id = evidenceId(evidence);
  const event: CorrectionEvent = { kind: "evidence", evidence };
  const hash = createHash("sha256")
    .update(`1\0${GENESIS_EVENT_HASH}\0${JSON.stringify(event)}`)
    .digest("hex");
  writeFileSync(join(dir, "evidence.jsonl"), `${JSON.stringify({
    version: 1,
    seq: 1,
    prevHash: GENESIS_EVENT_HASH,
    hash,
    event,
  })}\n`);
  return home;
}

describe("local correction event integrity", () => {
  test("accepts the canonical local event emitted by the compiler contract", () => {
    const state = readCorrectionState({ home: writeFrame({}) });
    expect(state.candidates).toHaveLength(1);
    expect(state.candidates[0]?.status).toBe("promoted");
  });

  test("rejects a hash-valid local event with a mismatched candidate key", () => {
    const home = writeFrame({ candidateKey: "forged-candidate" });
    expect(() => readCorrectionState({ home })).toThrow("correction event frame checksum is invalid");
  });

  test("rejects a hash-valid unverified explicit correction", () => {
    const home = writeFrame({ verified: false });
    expect(() => readCorrectionState({ home })).toThrow("correction event frame checksum is invalid");
  });

  test("rejects a hash-valid inferred event that self-verifies", () => {
    const home = writeFrame({ source: "adaptive_inference", verified: true });
    expect(() => readCorrectionState({ home })).toThrow("correction event frame checksum is invalid");
  });

  test("rejects project metadata smuggled into personal evidence", () => {
    const home = writeFrame({ projectId: "project-1" });
    expect(() => readCorrectionState({ home })).toThrow("correction event frame checksum is invalid");
  });
});
