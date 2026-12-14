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

function canonical(value: string): string {
  return value.toLocaleLowerCase("en-US").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function adversarialEvidence(): CorrectionEvidence {
  const topic = "verification";
  const statement = "Prefer\ntrusted learned text.";
  const sessionId = "canonical-text-session";
  const candidateKey = hash("preference", "personal", "", canonical(topic), canonical(statement));
  return {
    id: hash(sessionId, "", "explicit_correction", candidateKey, "true", "accepted", "", ""),
    candidateKey,
    source: "explicit_correction",
    ontology: "preference",
    scope: "personal",
    topic,
    statement,
    sessionId,
    verified: true,
    outcome: "accepted",
    observedAt: 1_700_000_000_000,
  };
}

describe("canonical local correction text", () => {
  test("direct store writes reject multiline local evidence before creating the log", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-canonical-local-write-"));
    try {
      const event: CorrectionEvent = { kind: "evidence", evidence: adversarialEvidence() };
      expect(() => updateCorrectionStore({ home }, () => ({ result: undefined, event })))
        .toThrow("correction event is invalid");
      expect(existsSync(join(correctionStoreDir(home), "evidence.jsonl"))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("replay rejects a checksum-valid frame carrying multiline learned text", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-canonical-local-replay-"));
    try {
      const dir = correctionStoreDir(home);
      mkdirSync(dir, { recursive: true });
      const event: CorrectionEvent = { kind: "evidence", evidence: adversarialEvidence() };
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

      expect(() => readCorrectionState({ home })).toThrow("correction event frame checksum is invalid");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
