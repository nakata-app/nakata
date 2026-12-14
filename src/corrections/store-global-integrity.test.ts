import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GENESIS_EVENT_HASH } from "./reducer.ts";
import { correctionStoreDir, readCorrectionState } from "./store.ts";
import type { CorrectionEvent, CorrectionEvidence } from "./types.ts";

function digest(label: string): string {
  return createHash("sha256").update(label).digest("hex");
}

function writeGlobalFrame(candidateKey?: string, projectDigest = digest("project-digest-1"), sessionDigest = digest("session-digest-1")): string {
  const home = mkdtempSync(join(tmpdir(), "taste-global-integrity-"));
  const dir = correctionStoreDir(home);
  mkdirSync(dir, { recursive: true });
  const evidence: CorrectionEvidence = {
    id: digest("global-evidence-1"),
    ...(candidateKey !== undefined ? { candidateKey } : {}),
    source: "verified_behavior",
    ontology: "rule",
    scope: "global",
    behaviorCode: "verify-before-claim",
    projectDigest,
    sessionDigest,
    verified: true,
    outcome: "accepted",
    observedAt: 1_700_000_000_000,
  };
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

describe("global correction event integrity", () => {
  test("accepts the canonical candidate key emitted by the compiler", () => {
    const home = writeGlobalFrame("global:verify-before-claim");
    const state = readCorrectionState({ home });
    expect(state.candidates).toHaveLength(1);
    expect(state.candidates[0]?.id).toBe("global:verify-before-claim");
  });

  test("rejects a hash-valid global event with a mismatched candidate key", () => {
    const home = writeGlobalFrame("global:concise-response");
    expect(() => readCorrectionState({ home })).toThrow("correction event frame checksum is invalid");
  });

  test("rejects a hash-valid global event with a missing candidate key", () => {
    const home = writeGlobalFrame();
    expect(() => readCorrectionState({ home })).toThrow("correction event frame checksum is invalid");
  });

  test("rejects a hash-valid global event with a non-HMAC project digest", () => {
    const home = writeGlobalFrame("global:verify-before-claim", "project-digest-1");
    expect(() => readCorrectionState({ home })).toThrow("correction event frame checksum is invalid");
  });

  test("rejects a hash-valid global event with a non-HMAC session digest", () => {
    const home = writeGlobalFrame("global:verify-before-claim", digest("project-digest-1"), "session-digest-1");
    expect(() => readCorrectionState({ home })).toThrow("correction event frame checksum is invalid");
  });
});
