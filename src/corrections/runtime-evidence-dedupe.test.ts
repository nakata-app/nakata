import { describe, expect, test } from "bun:test";
import type { DurabilityPoint } from "./types.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { learnFromProjectHistory } from "./project-runtime.ts";
import { learnFromSessions } from "./session-runtime.ts";
import { readCorrectionState } from "./store.ts";

describe("adaptive runtime evidence retry dedupe", () => {
  test("git retry after durable evidence but before cursor does not reinforce from a new live session", async () => {
    const home = mkdtempSync(join(tmpdir(), "taste-git-dedupe-"));
    const commits = [{
      sha: "a".repeat(40),
      subject: "keep verification deterministic",
      files: ["src/check.ts"],
      diff: "+const deterministic = true;",
    }];
    let failOnce = true;
    let calls = 0;
    const options = {
      home,
      model: { async infer() {
        calls += 1;
        return [{
          statement: "Prefer deterministic verification",
          category: "verification",
          scope: "project",
          confidence: 0.9,
          source: "git_history",
          references: [{ source: "git_history", ref: "commit:deterministic" }],
          supportingEvidence: ["deterministic verification change"],
          conflictingEvidence: [],
          observedAt: 123,
          learnerVersion: "1",
          schemaVersion: 1,
        }];
      } },
      failureInjector(point: DurabilityPoint) {
        if (failOnce && point === "after_state_rename") {
          failOnce = false;
          throw new Error("state renamed before cursor checkpoint");
        }
      },
    };

    const first = await learnFromProjectHistory(options, { projectId: "project-a", sessionId: "live-a", commits });
    expect(first.processed).toBe(false);
    const second = await learnFromProjectHistory(options, { projectId: "project-a", sessionId: "live-b", commits });
    expect(second.processed).toBe(true);
    expect(calls).toBe(2);

    const candidate = readCorrectionState({ home }).candidates.find((item) => item.statement === "Prefer deterministic verification");
    expect(candidate?.evidenceIds).toHaveLength(1);
    expect(candidate?.reinforcementCount).toBe(1);
  });

  test("historical retry after durable evidence but before cursor does not reinforce from a new live session", async () => {
    const home = mkdtempSync(join(tmpdir(), "taste-history-dedupe-"));
    const sessions = [{
      id: "history-1",
      source: "historical_session" as const,
      text: "The user repeatedly asks for deterministic verification before completion.",
    }];
    let failOnce = true;
    let calls = 0;
    const options = {
      home,
      model: { async infer() {
        calls += 1;
        return [{
          statement: "Prefer deterministic verification",
          category: "verification",
          scope: "personal",
          confidence: 0.9,
          source: "historical_session",
          references: [{ source: "historical_session", ref: "session:history-1" }],
          supportingEvidence: ["repeated verification request"],
          conflictingEvidence: [],
          observedAt: 123,
          learnerVersion: "1",
          schemaVersion: 1,
        }];
      } },
      failureInjector(point: DurabilityPoint) {
        if (failOnce && point === "after_state_rename") {
          failOnce = false;
          throw new Error("state renamed before cursor checkpoint");
        }
      },
    };

    const first = await learnFromSessions(options, { identity: "history:project-a", sessionId: "live-a", sessions });
    expect(first.processed).toBe(false);
    const second = await learnFromSessions(options, { identity: "history:project-a", sessionId: "live-b", sessions });
    expect(second.processed).toBe(true);
    expect(calls).toBe(2);

    const candidate = readCorrectionState({ home }).candidates.find((item) => item.statement === "Prefer deterministic verification");
    expect(candidate?.evidenceIds).toHaveLength(1);
    expect(candidate?.reinforcementCount).toBe(1);
  });
});
