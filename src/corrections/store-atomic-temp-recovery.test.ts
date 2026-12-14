import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { correctionStoreDir, readCorrectionState, updateCorrectionStore } from "./store.ts";
import type { CorrectionEvent, CorrectionEvidence } from "./types.ts";

function hash(...values: string[]): string {
  return createHash("sha256").update(values.join("\0")).digest("hex");
}

function canonical(value: string): string {
  return value.toLocaleLowerCase("en-US").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function candidateKey(topic: string, statement: string): string {
  return hash("preference", "personal", "", canonical(topic), canonical(statement));
}

function evidence(sessionId: string, observedAt: number): CorrectionEvidence {
  const topic = "durability";
  const statement = "Prefer recoverable atomic checkpoint writes.";
  const key = candidateKey(topic, statement);
  return {
    id: hash(sessionId, "", "explicit_correction", key, "true", "accepted", "", ""),
    candidateKey: key,
    source: "explicit_correction",
    ontology: "preference",
    scope: "personal",
    topic,
    statement,
    sessionId,
    verified: true,
    outcome: "accepted",
    observedAt,
  };
}

function append(home: string, event: CorrectionEvent, failureInjector?: (point: "after_event_parent_fsync" | "after_event_append" | "after_state_temp_fsync" | "after_state_rename" | "after_parent_fsync") => void): void {
  updateCorrectionStore({ home, failureInjector }, () => ({ result: undefined, event }));
}

test("pre-rename checkpoint failure cleans temp artifacts and recovers from the authoritative log", () => {
  const home = mkdtempSync(join(tmpdir(), "taste-atomic-temp-recovery-"));
  try {
    const first = evidence("atomic-session-1", 1_700_000_000_000);
    const second = evidence("atomic-session-2", 1_700_000_001_000);
    append(home, { kind: "evidence", evidence: first });

    expect(() => append(
      home,
      { kind: "evidence", evidence: second },
      (point) => {
        if (point === "after_state_temp_fsync") throw new Error("simulated pre-rename crash");
      },
    )).toThrow("simulated pre-rename crash");

    const leftovers = readdirSync(correctionStoreDir(home)).filter((name) => name.endsWith(".tmp"));
    expect(leftovers).toEqual([]);

    // The second event was fsynced before checkpoint publication. Recovery must
    // replay it from evidence.jsonl rather than lose it with the failed temp file.
    const state = readCorrectionState({ home });
    expect(state.eventCount).toBe(2);
    expect(state.evidenceIndex[first.id]?.evidence.id).toBe(first.id);
    expect(state.evidenceIndex[second.id]?.evidence.id).toBe(second.id);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
