import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { learnFromCompletedTurn } from "./adaptive-runtime.ts";
import { learnFromProjectHistory } from "./project-runtime.ts";
import { learnFromSessions } from "./session-runtime.ts";
import { readCorrectionState } from "./store.ts";

function candidate(source: "live_conversation" | "git_history" | "historical_session") {
  return [{
    statement: "Prefer small verified changes",
    category: "verification",
    scope: source === "git_history" ? "project" as const : "personal" as const,
    confidence: 0.9,
    source,
    references: [{ source, ref: "post-inference-abort" }],
    supportingEvidence: ["small verified changes"],
    conflictingEvidence: [],
    observedAt: 1,
    learnerVersion: "1",
    schemaVersion: 1,
  }];
}

describe("adaptive post-inference abort safety", () => {
  test("live inference resolved just before abort cannot persist evidence", async () => {
    const home = mkdtempSync(join(tmpdir(), "taste-live-post-abort-"));
    const controller = new AbortController();
    let release!: (value: unknown) => void;
    const promise = learnFromCompletedTurn({
      home,
      model: { infer: async () => await new Promise<unknown>((resolve) => { release = resolve; }) },
    }, {
      sessionId: "live-session",
      text: "Please keep future implementation changes small and verified before completion.",
      signal: controller.signal,
    });

    release(candidate("live_conversation"));
    controller.abort(new Error("late live cancellation"));
    const result = await promise;

    expect(result.observations).toHaveLength(0);
    expect(result.error).toBe("late live cancellation");
    expect(readCorrectionState({ home }).candidates).toHaveLength(0);
  });

  test("git inference resolved just before abort cannot persist evidence or cursor", async () => {
    const home = mkdtempSync(join(tmpdir(), "taste-git-post-abort-"));
    const controller = new AbortController();
    let release!: (value: unknown) => void;
    const commits = [{ sha: "a".repeat(40), subject: "small verified change", files: ["src/a.ts"], diff: "+export const a = true;" }];
    const promise = learnFromProjectHistory({
      home,
      model: { infer: async () => await new Promise<unknown>((resolve) => { release = resolve; }) },
    }, {
      projectId: "project-post-abort",
      sessionId: "git-session",
      commits,
      signal: controller.signal,
    });

    release(candidate("git_history"));
    controller.abort(new Error("late git cancellation"));
    const result = await promise;

    expect(result.processed).toBe(false);
    expect(readCorrectionState({ home }).candidates).toHaveLength(0);

    const retry = await learnFromProjectHistory({ home, model: { async infer() { return candidate("git_history"); } } }, {
      projectId: "project-post-abort",
      sessionId: "git-session",
      commits,
    });
    expect(retry.processed).toBe(true);
    expect(retry.candidates).toBe(1);
  });

  test("historical inference resolved just before abort cannot persist evidence or cursor", async () => {
    const home = mkdtempSync(join(tmpdir(), "taste-history-post-abort-"));
    const controller = new AbortController();
    let release!: (value: unknown) => void;
    const sessions = [{
      id: "history-1",
      source: "historical_session" as const,
      text: "Please keep future implementation changes small and verified before completion.",
    }];
    const promise = learnFromSessions({
      home,
      model: { infer: async () => await new Promise<unknown>((resolve) => { release = resolve; }) },
    }, {
      identity: "historical:project-post-abort",
      sessionId: "history-session",
      projectId: "project-post-abort",
      sessions,
      signal: controller.signal,
    });

    release(candidate("historical_session"));
    controller.abort(new Error("late history cancellation"));
    const result = await promise;

    expect(result.processed).toBe(false);
    expect(readCorrectionState({ home }).candidates).toHaveLength(0);

    const retry = await learnFromSessions({ home, model: { async infer() { return candidate("historical_session"); } } }, {
      identity: "historical:project-post-abort",
      sessionId: "history-session",
      projectId: "project-post-abort",
      sessions,
    });
    expect(retry.processed).toBe(true);
    expect(retry.candidates).toBe(1);
  });
});
