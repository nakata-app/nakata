import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GENESIS_EVENT_HASH } from "./reducer.ts";
import { correctionStoreDir, readCorrectionState, updateCorrectionStore } from "./store.ts";
import type { CorrectionEvent, CorrectionEvidence } from "./types.ts";

function hash(...values: string[]): string {
  return createHash("sha256").update(values.join("\0")).digest("hex");
}

function localEvidence(id: string): CorrectionEvidence {
  const topic = "verification";
  const statement = "Prefer canonical evidence identifiers.";
  const candidateKey = hash("preference", "personal", "", topic, "prefer canonical evidence identifiers");
  return {
    id,
    candidateKey,
    source: "explicit_correction",
    ontology: "preference",
    scope: "personal",
    topic,
    statement,
    sessionId: "canonical-id-session",
    verified: true,
    outcome: "accepted",
    observedAt: 1_700_000_000_000,
  };
}

function canonicalEvidenceId(evidence: CorrectionEvidence): string {
  return hash(
    evidence.sessionId!,
    evidence.projectId ?? "",
    evidence.source,
    evidence.candidateKey!,
    String(evidence.verified),
    evidence.outcome,
    evidence.conflictKey ?? "",
    evidence.polarity ?? "",
  );
}

function digestShapedMismatch(): CorrectionEvidence {
  const evidence = localEvidence("");
  const canonicalId = canonicalEvidenceId(evidence);
  const mismatchedId = canonicalId === "0".repeat(64) ? "1".repeat(64) : "0".repeat(64);
  return { ...evidence, id: mismatchedId };
}

function writeFrame(home: string, evidence: CorrectionEvidence): void {
  const dir = correctionStoreDir(home);
  mkdirSync(dir, { recursive: true });
  const event: CorrectionEvent = { kind: "evidence", evidence };
  const frameHash = createHash("sha256")
    .update(`1\0${GENESIS_EVENT_HASH}\0${JSON.stringify(event)}`)
    .digest("hex");
  writeFileSync(join(dir, "evidence.jsonl"), `${JSON.stringify({
    version: 1,
    seq: 1,
    prevHash: GENESIS_EVENT_HASH,
    hash: frameHash,
    event,
  })}\n`);
}

describe("correction evidence id encoding", () => {
  test("direct store writes reject noncanonical evidence ids before appending", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-invalid-evidence-id-write-"));
    try {
      const event: CorrectionEvent = { kind: "evidence", evidence: localEvidence("__proto__") };
      expect(() => updateCorrectionStore({ home }, () => ({ result: undefined, event }))).toThrow("correction event is invalid");
      expect(existsSync(join(correctionStoreDir(home), "evidence.jsonl"))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("direct store writes reject digest-shaped local ids that do not match compiler semantics", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-mismatched-evidence-id-write-"));
    try {
      const event: CorrectionEvent = { kind: "evidence", evidence: digestShapedMismatch() };
      expect(() => updateCorrectionStore({ home }, () => ({ result: undefined, event }))).toThrow("correction event is invalid");
      expect(existsSync(join(correctionStoreDir(home), "evidence.jsonl"))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("replay rejects checksum-valid frames with noncanonical evidence ids", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-invalid-evidence-id-replay-"));
    try {
      writeFrame(home, localEvidence("__proto__"));
      expect(() => readCorrectionState({ home })).toThrow("correction event frame checksum is invalid");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("replay rejects checksum-valid frames with digest-shaped local ids that do not match compiler semantics", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-mismatched-evidence-id-replay-"));
    try {
      writeFrame(home, digestShapedMismatch());
      expect(() => readCorrectionState({ home })).toThrow("correction event frame checksum is invalid");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
