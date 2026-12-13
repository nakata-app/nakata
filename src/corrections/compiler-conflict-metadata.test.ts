import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CorrectionCompiler, CorrectionInputError } from "./compiler.ts";
import { readCorrectionEvidence, readCorrectionState } from "./store.ts";

function input(sessionId: string, conflictKey?: string, polarity?: string) {
  return {
    sessionId,
    source: "explicit_correction" as const,
    ontology: "preference" as const,
    scope: "personal" as const,
    topic: "verification",
    statement: "Prefer deterministic verification before completion claims.",
    ...(conflictKey ? { conflictKey, polarity } : {}),
    verified: true,
    outcome: "accepted" as const,
  };
}

describe("candidate conflict metadata binding", () => {
  test("rejects a different conflict pair for an existing canonical candidate before append", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-conflict-metadata-"));
    try {
      const compiler = new CorrectionCompiler({ home, now: () => 1_700_000_000_000 });
      const first = compiler.observe(input("session-1", "response-length", "short"));
      expect(first.evidenceCreated).toBe(true);

      expect(() => compiler.observe(input("session-2", "response-tone", "formal")))
        .toThrow(CorrectionInputError);

      const evidence = readCorrectionEvidence({ home });
      const state = readCorrectionState({ home });
      expect(evidence).toHaveLength(1);
      expect(state.eventCount).toBe(1);
      expect(state.candidates[0]?.conflictKey).toBe("response-length");
      expect(state.candidates[0]?.polarity).toBe("short");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("allows conflict-free support evidence for a candidate that already has a conflict pair", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-conflict-support-"));
    try {
      let now = 1_700_000_000_000;
      const compiler = new CorrectionCompiler({ home, now: () => now++ });
      compiler.observe(input("session-1", "response-length", "short"));
      const supported = compiler.observe(input("session-2"));

      expect(supported.evidenceCreated).toBe(true);
      const state = readCorrectionState({ home });
      expect(state.eventCount).toBe(2);
      expect(state.candidates[0]?.conflictKey).toBe("response-length");
      expect(state.candidates[0]?.polarity).toBe("short");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
