import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CorrectionCompiler } from "./compiler.ts";
import { GENESIS_EVENT_HASH } from "./reducer.ts";
import { correctionStoreDir, readCorrectionState, updateCorrectionStore } from "./store.ts";
import type { CorrectionEvent, CorrectionEvidenceInput } from "./types.ts";

const input: CorrectionEvidenceInput = {
  sessionId: "timestamp-session",
  source: "explicit_correction",
  ontology: "preference",
  scope: "personal",
  topic: "verification",
  statement: "Prefer canonical timestamps.",
  verified: true,
  outcome: "accepted",
};

test("compiler rejects negative, fractional, and unsafe observed timestamps", () => {
  for (const observedAt of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const home = mkdtempSync(join(tmpdir(), "taste-timestamp-compiler-"));
    try {
      const compiler = new CorrectionCompiler({ home, now: () => observedAt });
      expect(() => compiler.observe(input)).toThrow("correction observedAt must be a non-negative safe integer");
      expect(existsSync(join(correctionStoreDir(home), "evidence.jsonl"))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
});

test("store refuses an invalid event before appending authoritative bytes", () => {
  const home = mkdtempSync(join(tmpdir(), "taste-timestamp-direct-store-"));
  try {
    const event: CorrectionEvent = {
      kind: "rollback",
      candidateId: "missing-candidate",
      reason: "invalid timestamp must be rejected first",
      observedAt: -1,
    };
    expect(() => updateCorrectionStore({ home }, () => ({ result: undefined, event }))).toThrow("correction event is invalid");
    expect(existsSync(join(correctionStoreDir(home), "evidence.jsonl"))).toBe(false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("replay rejects checksum-valid frames with noncanonical timestamps", () => {
  const home = mkdtempSync(join(tmpdir(), "taste-timestamp-replay-"));
  try {
    const dir = correctionStoreDir(home);
    mkdirSync(dir, { recursive: true });
    const event: CorrectionEvent = {
      kind: "rollback",
      candidateId: "candidate-1",
      reason: "adversarial timestamp",
      observedAt: -1,
    };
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

    expect(() => readCorrectionState({ home })).toThrow("correction event frame checksum is invalid");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
