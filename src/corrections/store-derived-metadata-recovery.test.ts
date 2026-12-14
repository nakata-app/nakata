import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CorrectionCompiler } from "./compiler.ts";
import { correctionStateHash } from "./reducer.ts";
import { correctionStoreDir, readCorrectionState } from "./store.ts";
import type { CorrectionState } from "./types.ts";

const observedAt = 1_700_000_000_000;
const sessionId = "derived-metadata-session";

function fixture(): { home: string; original: CorrectionState } {
  const home = mkdtempSync(join(tmpdir(), "taste-derived-metadata-"));
  new CorrectionCompiler({ home, now: () => observedAt }).observe({
    sessionId,
    source: "explicit_correction",
    ontology: "preference",
    scope: "personal",
    topic: "verification",
    statement: "Prefer authoritative derived metadata.",
    verified: true,
    outcome: "accepted",
  });
  const path = join(correctionStoreDir(home), "state.json");
  return { home, original: JSON.parse(readFileSync(path, "utf8")) as CorrectionState };
}

function writeTampered(home: string, state: CorrectionState): void {
  state.stateHash = correctionStateHash(state);
  writeFileSync(join(correctionStoreDir(home), "state.json"), `${JSON.stringify(state, null, 2)}\n`);
}

function assertRecovered(home: string, original: CorrectionState): void {
  const recovered = readCorrectionState({ home });
  expect(recovered.eventCount).toBe(original.eventCount);
  expect(recovered.lastEventHash).toBe(original.lastEventHash);
  expect(recovered.candidates).toEqual(original.candidates);
  expect(recovered.evidenceIndex).toEqual(original.evidenceIndex);
}

describe("derived correction checkpoint metadata", () => {
  const cases: Array<[string, (state: CorrectionState) => void]> = [
    ["last-observed timestamp", (state) => { state.candidates[0]!.lastObservedAt = observedAt + 1; }],
    ["missing last-observed timestamp", (state) => { delete state.candidates[0]!.lastObservedAt; }],
    ["reinforcement count", (state) => { state.candidates[0]!.reinforcementCount = 99; }],
    ["missing reinforcement count", (state) => { delete state.candidates[0]!.reinforcementCount; }],
    ["missing contradiction count", (state) => { delete state.candidates[0]!.contradictionCount; }],
    ["candidate statement text", (state) => { state.candidates[0]!.statement = "Prefer\nauthoritative derived metadata."; }],
    ["duplicate evidence ids", (state) => { state.candidates[0]!.evidenceIds.push(state.candidates[0]!.evidenceIds[0]!); }],
    ["duplicate session ids", (state) => { state.candidates[0]!.sessionIds.push(sessionId); }],
    ["extra session id", (state) => { state.candidates[0]!.sessionIds.push("forged-session"); }],
    ["impossible promoted confidence", (state) => { state.candidates[0]!.confidence = 0.5; }],
  ];

  for (const [name, mutate] of cases) {
    test(`rebuilds a self-hashed checkpoint with tampered ${name}`, () => {
      const { home, original } = fixture();
      try {
        const tampered = structuredClone(original);
        mutate(tampered);
        writeTampered(home, tampered);
        assertRecovered(home, original);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });
  }
});
