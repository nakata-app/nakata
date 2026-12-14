import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CorrectionCompiler } from "./compiler.ts";
import { readCorrectionEvidence, readCorrectionState } from "./store.ts";
import type { CorrectionSource } from "./types.ts";

const adaptiveSources: CorrectionSource[] = [
  "adaptive_inference",
  "git_history",
  "historical_session",
  "imported_session",
];

describe("adaptive evidence persistence", () => {
  test("all inferred sources survive event-log and checkpoint replay", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-store-"));
    const compiler = new CorrectionCompiler({ home, now: () => 1_700_000_000_000 });

    for (const source of adaptiveSources) {
      compiler.observe({
        sessionId: `session-${source}`,
        source,
        ontology: "preference",
        scope: "personal",
        topic: "Response style",
        statement: "Keep explanations concise and structured.",
        verified: false,
        outcome: "accepted",
      });
    }

    const evidence = readCorrectionEvidence({ home });
    expect(evidence).toHaveLength(adaptiveSources.length);
    expect(new Set(evidence.map((item) => item.source))).toEqual(new Set(adaptiveSources));

    const state = readCorrectionState({ home });
    expect(Object.keys(state.evidenceIndex)).toHaveLength(adaptiveSources.length);
    expect(state.candidates).toHaveLength(1);
    expect(state.candidates[0]?.status).toBe("candidate");
  });
});
