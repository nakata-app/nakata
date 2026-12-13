import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { CorrectionInputError } from "./types.ts";
import { correctionStoreDir, readCorrectionEvidence, updateCorrectionStore } from "./store.ts";
import type { CorrectionEvidence } from "./types.ts";

function hash(...values: string[]): string {
  return createHash("sha256").update(values.join("\0")).digest("hex");
}
function canonical(value: string): string {
  return value.toLocaleLowerCase("en-US").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}
function evidence(sessionId: string, conflictKey: string, polarity: string): CorrectionEvidence {
  const topic = "verification";
  const statement = "Prefer deterministic verification before completion claims.";
  const candidateKey = hash("preference", "personal", "", canonical(topic), canonical(statement));
  return {
    id: hash(sessionId, "", "explicit_correction", candidateKey, "true", "accepted", conflictKey, polarity),
    candidateKey,
    source: "explicit_correction",
    ontology: "preference",
    scope: "personal",
    topic,
    statement,
    sessionId,
    conflictKey,
    polarity,
    verified: true,
    outcome: "accepted",
    observedAt: 1_700_000_000_000,
  };
}

describe("correction store reducer rollback", () => {
  test("a reducer rejection cannot persist an authoritative event frame", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-reducer-rollback-"));
    try {
      const first = evidence("session-1", "response-length", "short");
      updateCorrectionStore({ home }, () => ({ result: undefined, event: { kind: "evidence", evidence: first } }));
      const path = join(correctionStoreDir(home), "evidence.jsonl");
      const before = statSync(path).size;
      const second = evidence("session-2", "response-tone", "formal");
      expect(() => updateCorrectionStore({ home }, () => ({ result: undefined, event: { kind: "evidence", evidence: second } })))
        .toThrow(CorrectionInputError);
      expect(statSync(path).size).toBe(before);
      expect(readCorrectionEvidence({ home })).toHaveLength(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
