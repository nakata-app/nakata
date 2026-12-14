import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { learnFromProjectHistory } from "./project-runtime.ts";
import { learnFromSessions } from "./session-runtime.ts";
import { readCorrectionState } from "./store.ts";

describe("adaptive learner abort safety", () => {
  test("aborted git output cannot write evidence or consume the replay cursor", async () => {
    const home = mkdtempSync(join(tmpdir(), "taste-abort-project-"));
    const commits = [{
      sha: "abort-project-1",
      subject: "small reviewable patch",
      files: ["src/a.ts"],
      diff: "+const reviewable = true;",
    }];
    let calls = 0;
    const model = { async infer() {
      calls += 1;
      return [{
        statement: "Prefer small reviewable patches",
        category: "refactoring",
        scope: "project",
        confidence: 0.9,
        source: "git_history",
        references: [{ source: "git_history", ref: "commit:abort-project-1" }],
        supportingEvidence: ["small patch"],
        conflictingEvidence: [],
        observedAt: 1,
        learnerVersion: "1",
        schemaVersion: 1,
      }];
    } };
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));

    const aborted = await learnFromProjectHistory(
      { home, model },
      { projectId: "project-abort", sessionId: "session-abort", commits, signal: controller.signal },
    );
    expect(aborted.processed).toBe(false);
    expect(calls).toBe(0);
    expect(readCorrectionState({ home }).candidates).toHaveLength(0);

    const retry = await learnFromProjectHistory(
      { home, model },
      { projectId: "project-abort", sessionId: "session-abort", commits },
    );
    expect(retry.processed).toBe(true);
    expect(retry.candidates).toBe(1);
    expect(calls).toBe(1);
  });

  test("aborted historical output cannot write evidence or consume the replay cursor", async () => {
    const home = mkdtempSync(join(tmpdir(), "taste-abort-session-"));
    const sessions = [{
      id: "history-1",
      source: "historical_session" as const,
      text: "Please keep changes small and verify them before completion.",
      projectId: "project-history",
    }];
    let calls = 0;
    const model = { async infer() {
      calls += 1;
      return [{
        statement: "Prefer verified small changes",
        category: "verification",
        scope: "project",
        confidence: 0.9,
        source: "historical_session",
        references: [{ source: "historical_session", ref: "history-1" }],
        supportingEvidence: ["verify changes"],
        conflictingEvidence: [],
        observedAt: 1,
        learnerVersion: "1",
        schemaVersion: 1,
      }];
    } };
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));

    const aborted = await learnFromSessions(
      { home, model },
      {
        identity: "historical:project-history",
        sessionId: "session-history",
        projectId: "project-history",
        sessions,
        signal: controller.signal,
      },
    );
    expect(aborted.processed).toBe(false);
    expect(calls).toBe(0);
    expect(readCorrectionState({ home }).candidates).toHaveLength(0);

    const retry = await learnFromSessions(
      { home, model },
      {
        identity: "historical:project-history",
        sessionId: "session-history",
        projectId: "project-history",
        sessions,
      },
    );
    expect(retry.processed).toBe(true);
    expect(retry.candidates).toBe(1);
    expect(calls).toBe(1);
  });
});
