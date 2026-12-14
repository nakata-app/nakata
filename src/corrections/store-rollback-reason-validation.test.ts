import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CorrectionCompiler } from "./compiler.ts";
import { correctionStoreDir, readCorrectionState, updateCorrectionStore } from "./store.ts";
import type { CorrectionEvent } from "./types.ts";

function fixture(): { home: string; candidateId: string } {
  const home = mkdtempSync(join(tmpdir(), "taste-rollback-reason-"));
  new CorrectionCompiler({ home, now: () => 1_700_000_000_000 }).observe({
    sessionId: "rollback-reason-session",
    source: "explicit_correction",
    ontology: "preference",
    scope: "personal",
    topic: "verification",
    statement: "Prefer bounded rollback reasons.",
    verified: true,
    outcome: "accepted",
  });
  const candidateId = readCorrectionState({ home }).candidates[0]!.id;
  return { home, candidateId };
}

describe("correction rollback reason validation", () => {
  test("direct store writes reject noncanonical rollback reasons without growing the log", () => {
    for (const reason of ["", " padded ", "two\nlines", "x".repeat(201)]) {
      const { home, candidateId } = fixture();
      try {
        const path = join(correctionStoreDir(home), "evidence.jsonl");
        const before = statSync(path).size;
        const event: CorrectionEvent = {
          kind: "rollback",
          candidateId,
          reason,
          observedAt: 1_700_000_001_000,
        };
        expect(() => updateCorrectionStore({ home }, () => ({ result: undefined, event })))
          .toThrow("correction event is invalid");
        expect(statSync(path).size).toBe(before);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    }
  });

  test("replay rejects a checksum-valid frame with an oversized rollback reason", () => {
    const { home, candidateId } = fixture();
    try {
      const state = readCorrectionState({ home });
      const event: CorrectionEvent = {
        kind: "rollback",
        candidateId,
        reason: "x".repeat(201),
        observedAt: 1_700_000_001_000,
      };
      const seq = state.eventCount + 1;
      const frameHash = createHash("sha256")
        .update(`${seq}\0${state.lastEventHash}\0${JSON.stringify(event)}`)
        .digest("hex");
      appendFileSync(join(correctionStoreDir(home), "evidence.jsonl"), `${JSON.stringify({
        version: 1,
        seq,
        prevHash: state.lastEventHash,
        hash: frameHash,
        event,
      })}\n`);

      expect(() => readCorrectionState({ home })).toThrow("correction event frame checksum is invalid");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
