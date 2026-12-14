import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CorrectionCompiler } from "./compiler.ts";
import { correctionStoreDir, readCorrectionEvidence, updateCorrectionStore } from "./store.ts";
import type { CorrectionEvent } from "./types.ts";

describe("correction store pre-append validation", () => {
  test("unknown rollback is rejected before authoritative bytes are written", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-preappend-rollback-"));
    try {
      const event: CorrectionEvent = {
        kind: "rollback",
        candidateId: "missing-candidate",
        reason: "candidate does not exist",
        observedAt: 1_700_000_000_000,
      };
      expect(() => updateCorrectionStore({ home }, () => ({ result: undefined, event })))
        .toThrow("correction rollback references unknown candidate");
      expect(existsSync(join(correctionStoreDir(home), "evidence.jsonl"))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("duplicate evidence is rejected without growing the event log", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-preappend-duplicate-"));
    try {
      new CorrectionCompiler({ home, now: () => 1_700_000_000_000 }).observe({
        sessionId: "duplicate-session",
        source: "explicit_correction",
        ontology: "preference",
        scope: "personal",
        topic: "verification",
        statement: "Prefer one authoritative frame per evidence identity.",
        verified: true,
        outcome: "accepted",
      });
      const [evidence] = readCorrectionEvidence({ home });
      expect(evidence).toBeDefined();
      const path = join(correctionStoreDir(home), "evidence.jsonl");
      const before = statSync(path).size;
      const event: CorrectionEvent = { kind: "evidence", evidence: evidence! };

      expect(() => updateCorrectionStore({ home }, () => ({ result: undefined, event })))
        .toThrow("correction evidence already exists");
      expect(statSync(path).size).toBe(before);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
