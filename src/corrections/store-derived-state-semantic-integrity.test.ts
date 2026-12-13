import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CorrectionCompiler } from "./compiler.ts";
import { correctionStateHash } from "./reducer.ts";
import { correctionStoreDir, readCorrectionState } from "./store.ts";
import type { CorrectionState } from "./types.ts";

function fixture(): { home: string; evidenceId: string } {
  const home = mkdtempSync(join(tmpdir(), "taste-derived-semantic-integrity-"));
  const compiler = new CorrectionCompiler({ home, now: () => 1_700_000_000_000 });
  const observed = compiler.observe({
    sessionId: "derived-semantic-session-1",
    source: "explicit_correction",
    ontology: "preference",
    scope: "personal",
    topic: "verification",
    statement: "Prefer reducer-backed derived state.",
    verified: true,
    outcome: "accepted",
  });
  return { home, evidenceId: observed.evidence.id };
}

function rewriteState(home: string, mutate: (state: CorrectionState) => void): void {
  const path = join(correctionStoreDir(home), "state.json");
  const state = JSON.parse(readFileSync(path, "utf8")) as CorrectionState;
  mutate(state);
  state.stateHash = correctionStateHash(state);
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`);
}

test("rehashing an out-of-range derived confidence cannot override reducer state", () => {
  const { home } = fixture();
  try {
    rewriteState(home, (state) => {
      state.candidates[0]!.confidence = 4.2;
    });

    const repaired = readCorrectionState({ home });
    expect(repaired.candidates).toHaveLength(1);
    expect(repaired.candidates[0]!.confidence).toBeGreaterThanOrEqual(0);
    expect(repaired.candidates[0]!.confidence).toBeLessThanOrEqual(1);
    expect(repaired.candidates[0]!.confidence).not.toBe(4.2);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("rehashing a one-way evidence link cannot hide candidate evidence", () => {
  const { home, evidenceId } = fixture();
  try {
    rewriteState(home, (state) => {
      // Keep evidenceIndex -> candidate intact while deleting the candidate's
      // reverse link. Without bidirectional validation this could exploit the
      // evidence-less legacy promotion exception and suppress reducer semantics.
      state.candidates[0]!.evidenceIds = [];
    });

    const repaired = readCorrectionState({ home });
    expect(repaired.candidates).toHaveLength(1);
    expect(repaired.candidates[0]!.evidenceIds).toEqual([evidenceId]);
    expect(repaired.evidenceIndex[evidenceId]?.candidateId).toBe(repaired.candidates[0]!.id);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
