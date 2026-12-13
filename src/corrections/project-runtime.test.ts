import { describe, expect, test } from "bun:test";
import type { DurabilityPoint } from "./types.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdaptiveDiagnostics } from "./adaptive-diagnostics.ts";
import { learnFromProjectHistory } from "./project-runtime.ts";
import { readCorrectionState } from "./store.ts";

describe("project adaptive runtime", () => {
  test("git inference stays candidate and processed history is replay-safe", async () => {
    const home = mkdtempSync(join(tmpdir(), "taste-project-runtime-"));
    const diagnostics = new AdaptiveDiagnostics();
    const commits = [{ sha: "abc123", subject: "keep patches small", files: ["src/a.ts"], diff: "+const small = true;" }];
    let calls = 0;
    const model = { async infer() {
      calls += 1;
      return [{
        statement: "Prefer small reviewable patches",
        category: "refactoring",
        scope: "project",
        confidence: 0.91,
        source: "git_history",
        references: [{ source: "git_history", ref: "commit:abc123" }],
        supportingEvidence: ["small focused commit"],
        conflictingEvidence: [],
        observedAt: 123,
        learnerVersion: "1",
        schemaVersion: 1,
      }];
    } };

    const first = await learnFromProjectHistory({ home, model, diagnostics }, { projectId: "project-a", sessionId: "session-a", commits });
    expect(first.processed).toBe(true);
    expect(first.candidates).toBe(1);
    expect(readCorrectionState({ home }).candidates.some((candidate) => candidate.status === "candidate")).toBe(true);
    expect(diagnostics.snapshot().some((entry) => entry.kind === "source_processed" && entry.source === "git_history")).toBe(true);

    const second = await learnFromProjectHistory({ home, model, diagnostics }, { projectId: "project-a", sessionId: "session-a", commits });
    expect(second.processed).toBe(false);
    expect(calls).toBe(1);
  });

  test("wrong-source model output is retryable and never advances the git cursor", async () => {
    const home = mkdtempSync(join(tmpdir(), "taste-project-source-"));
    const commits = [{ sha: "def456", subject: "focused patch", files: ["src/b.ts"], diff: "+const focused = true;" }];
    let calls = 0;
    const model = { async infer() {
      calls += 1;
      return [{
        statement: "Prefer focused patches",
        category: "refactoring",
        scope: "project",
        confidence: 0.9,
        source: "live_conversation",
        references: [{ source: "live_conversation", ref: "turn:1" }],
        supportingEvidence: ["focused patch"],
        conflictingEvidence: [],
        observedAt: 123,
        learnerVersion: "1",
        schemaVersion: 1,
      }];
    } };

    const first = await learnFromProjectHistory({ home, model }, { projectId: "project-b", sessionId: "session-b", commits });
    const second = await learnFromProjectHistory({ home, model }, { projectId: "project-b", sessionId: "session-b", commits });
    expect(first.processed).toBe(false);
    expect(second.processed).toBe(false);
    expect(calls).toBe(2);
    expect(readCorrectionState({ home }).candidates).toHaveLength(0);
  });

  test("malformed output retries while a valid empty array checkpoints git history", async () => {
    const home = mkdtempSync(join(tmpdir(), "taste-project-malformed-"));
    const commits = [{ sha: "malformed123", subject: "deterministic patch", files: ["src/malformed.ts"], diff: "+const deterministic = true;" }];
    let calls = 0;
    const model = { async infer() {
      calls += 1;
      if (calls === 1) return [{ broken: true }];
      return [];
    } };

    const first = await learnFromProjectHistory({ home, model }, { projectId: "project-malformed", sessionId: "session-malformed", commits });
    expect(first.processed).toBe(false);
    const second = await learnFromProjectHistory({ home, model }, { projectId: "project-malformed", sessionId: "session-malformed", commits });
    expect(second.processed).toBe(true);
    expect(second.candidates).toBe(0);
    const third = await learnFromProjectHistory({ home, model }, { projectId: "project-malformed", sessionId: "session-malformed", commits });
    expect(third.processed).toBe(false);
    expect(calls).toBe(2);
  });

  test("store failure does not advance the project cursor", async () => {
    const home = mkdtempSync(join(tmpdir(), "taste-project-retry-"));
    const commits = [{ sha: "retry123", subject: "small retryable patch", files: ["src/retry.ts"], diff: "+const retryable = true;" }];
    let calls = 0;
    let failOnce = true;
    const model = { async infer() {
      calls += 1;
      return [{
        statement: "Prefer retryable reviewable changes",
        category: "workflow",
        scope: "project",
        confidence: 0.9,
        source: "git_history",
        references: [{ source: "git_history", ref: "commit:retry123" }],
        supportingEvidence: ["retryable patch"],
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

    const first = await learnFromProjectHistory(options, { projectId: "project-retry", sessionId: "session-retry", commits });
    expect(first.processed).toBe(false);
    expect(calls).toBe(1);

    const second = await learnFromProjectHistory(options, { projectId: "project-retry", sessionId: "session-retry", commits });
    expect(second.processed).toBe(true);
    expect(calls).toBe(2);

    const third = await learnFromProjectHistory(options, { projectId: "project-retry", sessionId: "session-retry", commits });
    expect(third.processed).toBe(false);
    expect(calls).toBe(2);
  });
});
