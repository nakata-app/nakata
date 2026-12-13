import { describe, expect, test } from "bun:test";
import type { DurabilityPoint } from "./types.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdaptiveDiagnostics } from "./adaptive-diagnostics.ts";
import { learnFromSessions } from "./session-runtime.ts";
import { readCorrectionState } from "./store.ts";

describe("session adaptive runtime", () => {
  test("historical inference stays candidate and processed sessions are replay-safe", async () => {
    const home = mkdtempSync(join(tmpdir(), "taste-session-runtime-"));
    const diagnostics = new AdaptiveDiagnostics();
    const sessions = [{ id: "history-1", source: "historical_session" as const, text: "The user repeatedly asks to verify before claiming completion." }];
    let calls = 0;
    const model = { async infer() {
      calls += 1;
      return [{
        statement: "Verify before claiming completion",
        category: "verification",
        scope: "personal",
        confidence: 0.94,
        source: "historical_session",
        references: [{ source: "historical_session", ref: "session:history-1" }],
        supportingEvidence: ["repeated verification requests"],
        conflictingEvidence: [],
        observedAt: 123,
        learnerVersion: "1",
        schemaVersion: 1,
      }];
    } };

    const first = await learnFromSessions({ home, model, diagnostics }, { identity: "history", sessionId: "learner-session", sessions });
    expect(first.processed).toBe(true);
    expect(first.candidates).toBe(1);
    expect(readCorrectionState({ home }).candidates.some((candidate) => candidate.status === "candidate")).toBe(true);
    expect(diagnostics.snapshot().some((entry) => entry.kind === "source_processed" && entry.source === "historical_session")).toBe(true);

    const second = await learnFromSessions({ home, model, diagnostics }, { identity: "history", sessionId: "learner-session", sessions });
    expect(second.processed).toBe(false);
    expect(calls).toBe(1);
  });

  test("wrong-source model output is retryable and never advances the historical cursor", async () => {
    const home = mkdtempSync(join(tmpdir(), "taste-session-source-"));
    const sessions = [{ id: "history-2", source: "historical_session" as const, text: "User asks for minimal reviewable changes." }];
    let calls = 0;
    const model = { async infer() {
      calls += 1;
      return [{
        statement: "Prefer minimal reviewable changes",
        category: "refactoring",
        scope: "personal",
        confidence: 0.9,
        source: "imported_session",
        references: [{ source: "imported_session", ref: "session:import-1" }],
        supportingEvidence: ["minimal changes"],
        conflictingEvidence: [],
        observedAt: 123,
        learnerVersion: "1",
        schemaVersion: 1,
      }];
    } };

    const first = await learnFromSessions({ home, model }, { identity: "history-source", sessionId: "learner-session", sessions });
    const second = await learnFromSessions({ home, model }, { identity: "history-source", sessionId: "learner-session", sessions });
    expect(first.processed).toBe(false);
    expect(second.processed).toBe(false);
    expect(calls).toBe(2);
    expect(readCorrectionState({ home }).candidates).toHaveLength(0);
  });

  test("malformed output retries while a valid empty array checkpoints the batch", async () => {
    const home = mkdtempSync(join(tmpdir(), "taste-session-malformed-"));
    const sessions = [{ id: "history-malformed", source: "historical_session" as const, text: "User consistently prefers focused deterministic verification." }];
    let calls = 0;
    const model = { async infer() {
      calls += 1;
      if (calls === 1) return { malformed: true };
      return [];
    } };

    const first = await learnFromSessions({ home, model }, { identity: "history-malformed", sessionId: "learner-session", sessions });
    expect(first.processed).toBe(false);
    const second = await learnFromSessions({ home, model }, { identity: "history-malformed", sessionId: "learner-session", sessions });
    expect(second.processed).toBe(true);
    expect(second.candidates).toBe(0);
    const third = await learnFromSessions({ home, model }, { identity: "history-malformed", sessionId: "learner-session", sessions });
    expect(third.processed).toBe(false);
    expect(calls).toBe(2);
  });

  test("store failure does not advance the session cursor", async () => {
    const home = mkdtempSync(join(tmpdir(), "taste-session-retry-"));
    const sessions = [{ id: "history-retry", source: "historical_session" as const, text: "The user repeatedly asks for durable retryable workflows." }];
    let calls = 0;
    let failOnce = true;
    const model = { async infer() {
      calls += 1;
      return [{
        statement: "Prefer durable retryable workflows",
        category: "workflow",
        scope: "personal",
        confidence: 0.9,
        source: "historical_session",
        references: [{ source: "historical_session", ref: "session:history-retry" }],
        supportingEvidence: ["retryable workflow request"],
        conflictingEvidence: [],
        observedAt: 123,
        learnerVersion: "1",
        schemaVersion: 1,
      }];
    } };
    const options = {
      home,
      model,
      failureInjector(point: DurabilityPoint) {
        if (failOnce && point === "after_event_append") { failOnce = false; throw new Error("simulated store failure"); }
      },
    };

    const first = await learnFromSessions(options, { identity: "history-retry", sessionId: "learner-session", sessions });
    expect(first.processed).toBe(false);
    expect(calls).toBe(1);

    const second = await learnFromSessions(options, { identity: "history-retry", sessionId: "learner-session", sessions });
    expect(second.processed).toBe(true);
    expect(calls).toBe(2);

    const third = await learnFromSessions(options, { identity: "history-retry", sessionId: "learner-session", sessions });
    expect(third.processed).toBe(false);
    expect(calls).toBe(2);
  });
});
