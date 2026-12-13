import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CorrectionCompiler, CorrectionInputError } from "./compiler.ts";
import { readCorrectionState } from "./store.ts";

describe("explicit correction trust boundary", () => {
  for (const input of [
    { verified: false, outcome: "accepted" as const },
    { verified: true, outcome: "rejected" as const },
    { verified: true, outcome: "failed" as const },
  ]) {
    test(`rejects verified=${input.verified} outcome=${input.outcome}`, () => {
      const home = mkdtempSync(join(tmpdir(), "taste-explicit-trust-"));
      const compiler = new CorrectionCompiler({ home });
      expect(() => compiler.observe({
        sessionId: "session-1",
        source: "explicit_correction",
        ontology: "preference",
        scope: "personal",
        topic: "verification",
        statement: "Verify completion claims.",
        verified: input.verified,
        outcome: input.outcome,
      })).toThrow(CorrectionInputError);
      expect(readCorrectionState({ home }).candidates).toHaveLength(0);
    });
  }
});
