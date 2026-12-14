import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GENESIS_EVENT_HASH } from "./reducer.ts";
import { correctionStoreDir, readCorrectionEvidence, readCorrectionState } from "./store.ts";
import type { CorrectionEvent, CorrectionEvidence } from "./types.ts";

function hash(...values: string[]): string {
  return createHash("sha256").update(values.join("\0")).digest("hex");
}

function canonical(value: string): string {
  return value.toLocaleLowerCase("en-US").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function localCandidateKey(topic: string, statement: string): string {
  return hash("preference", "personal", "", canonical(topic), canonical(statement));
}

function frameLine(): string {
  const topic = "verification";
  const statement = "Prefer canonical authoritative logs.";
  const sessionId = "canonical-log-session-1";
  const candidateKey = localCandidateKey(topic, statement);
  const evidence: CorrectionEvidence = {
    id: hash(sessionId, "", "explicit_correction", candidateKey, "true", "accepted", "", ""),
    candidateKey,
    source: "explicit_correction",
    ontology: "preference",
    scope: "personal",
    topic,
    statement,
    sessionId,
    verified: true,
    outcome: "accepted",
    observedAt: 1_700_000_000_000,
  };
  const event: CorrectionEvent = { kind: "evidence", evidence };
  const frameHash = createHash("sha256")
    .update(`1\0${GENESIS_EVENT_HASH}\0${JSON.stringify(event)}`)
    .digest("hex");
  return JSON.stringify({ version: 1, seq: 1, prevHash: GENESIS_EVENT_HASH, hash: frameHash, event });
}

function fixture(log: string): string {
  const home = mkdtempSync(join(tmpdir(), "taste-event-log-canonicality-"));
  const dir = correctionStoreDir(home);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "evidence.jsonl"), log);
  return home;
}

describe("authoritative correction event-log canonicality", () => {
  for (const [name, log] of [
    ["leading empty frame", `\n${frameLine()}\n`],
    ["interior/trailing empty frame", `${frameLine()}\n\n`],
  ] as const) {
    test(`rejects ${name} instead of silently skipping bytes`, () => {
      const home = fixture(log);
      try {
        expect(() => readCorrectionEvidence({ home })).toThrow("correction event frame is empty");
        expect(() => readCorrectionState({ home })).toThrow("correction event frame is empty");
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });
  }
});
