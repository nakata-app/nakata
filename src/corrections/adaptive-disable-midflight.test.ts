import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adaptiveCursor } from "./adaptive-cursor.ts";
import { learnFromCompletedTurn, type AdaptiveTasteModel } from "./adaptive-runtime.ts";
import { setAdaptiveLearningEnabled } from "./adaptive-settings.ts";
import { learnFromProjectHistory } from "./project-runtime.ts";
import { learnFromSessions } from "./session-runtime.ts";
import { readCorrectionState } from "./store.ts";

function disablingModel(home: string, source: "live_conversation" | "git_history" | "historical_session"): AdaptiveTasteModel {
  return {
    async infer() {
      setAdaptiveLearningEnabled(false, home);
      return [{
        statement: "Prefer deterministic verification before completion claims.",
        category: "verification",
        scope: "personal",
        confidence: 0.9,
        source,
        references: [{ source, ref: "evidence-1" }],
        supportingEvidence: ["verification preference"],
        conflictingEvidence: [],
        observedAt: Date.now(),
        learnerVersion: "1",
        schemaVersion: 1,
      }];
    },
  };
}

test("persisted opt-out prevents every direct adaptive runtime from calling its model", async () => {
  const home = mkdtempSync(join(tmpdir(), "taste-disable-before-infer-"));
  setAdaptiveLearningEnabled(false, home);
  let calls = 0;
  const model: AdaptiveTasteModel = {
    async infer() {
      calls += 1;
      return [];
    },
  };

  const live = await learnFromCompletedTurn(
    { home, model },
    { sessionId: "live-session", text: "Please always verify material changes before reporting completion in future work." },
  );
  const historical = await learnFromSessions(
    { home, model },
    {
      identity: "historical:disabled-project",
      sessionId: "current-session",
      projectId: "disabled-project",
      sessions: [{
        id: "history-1",
        source: "historical_session",
        projectId: "disabled-project",
        text: "Prefer deterministic verification and reviewable changes.",
      }],
    },
  );
  const git = await learnFromProjectHistory(
    { home, model },
    {
      projectId: "disabled-project",
      sessionId: "current-session",
      commits: [{
        sha: "b".repeat(40),
        subject: "tighten verification",
        files: ["src/a.ts"],
        diff: "+export const verified = true;",
      }],
    },
  );

  expect(calls).toBe(0);
  expect(live.triggered).toBe(false);
  expect(historical.processed).toBe(false);
  expect(git.processed).toBe(false);
  expect(readCorrectionState({ home }).candidates).toHaveLength(0);
});

test("live learner does not persist a result after adaptive learning is disabled in flight", async () => {
  const home = mkdtempSync(join(tmpdir(), "taste-disable-live-"));
  const result = await learnFromCompletedTurn(
    { home, enabled: true, model: disablingModel(home, "live_conversation") },
    { sessionId: "live-session", text: "Please always verify material changes before reporting completion in future work." },
  );

  expect(result.error).toContain("adaptive learning disabled");
  expect(readCorrectionState({ home }).candidates).toHaveLength(0);
});

test("historical session learner does not persist evidence or checkpoints after opt-out", async () => {
  const home = mkdtempSync(join(tmpdir(), "taste-disable-session-"));
  const identity = "historical:project-disable";
  const result = await learnFromSessions(
    { home, model: disablingModel(home, "historical_session") },
    {
      identity,
      sessionId: "current-session",
      projectId: "project-disable",
      sessions: [{
        id: "history-1",
        source: "historical_session",
        projectId: "project-disable",
        text: "Prefer deterministic verification and reviewable changes.",
      }],
    },
  );

  expect(result.processed).toBe(false);
  expect(result.error).toContain("adaptive learning disabled");
  expect(readCorrectionState({ home }).candidates).toHaveLength(0);
  expect(adaptiveCursor("historical_session", identity, home)).toBeUndefined();
});

test("git learner does not persist evidence or checkpoints after opt-out", async () => {
  const home = mkdtempSync(join(tmpdir(), "taste-disable-git-"));
  const projectId = "project-disable-git";
  const result = await learnFromProjectHistory(
    { home, model: disablingModel(home, "git_history") },
    {
      projectId,
      sessionId: "current-session",
      commits: [{
        sha: "a".repeat(40),
        subject: "tighten verification",
        files: ["src/a.ts"],
        diff: "+export const verified = true;",
      }],
    },
  );

  expect(result.processed).toBe(false);
  expect(result.error).toContain("adaptive learning disabled");
  expect(readCorrectionState({ home }).candidates).toHaveLength(0);
  expect(adaptiveCursor("git_history", projectId, home)).toBeUndefined();
});
