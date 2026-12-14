import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendMessage, createSession } from "../session/store.ts";
import { collectSessionLearningInputs } from "./production-context-learning.ts";
import { buildSessionLearningBatch, markSessionLearningBatch } from "./session-learning.ts";

test("production session discovery advances beyond the first 20 checkpointed sessions", () => {
  const home = mkdtempSync(join(tmpdir(), "taste-production-session-backlog-"));
  const cwd = mkdtempSync(join(tmpdir(), "taste-production-session-project-"));
  const projectId = "project-backlog";

  for (let index = 1; index <= 25; index++) {
    const handle = createSession(cwd, home);
    appendMessage(handle, {
      type: "user",
      content: `Prefer deterministic verification and reviewable changes in historical session ${index}.`,
    });
  }

  const first = collectSessionLearningInputs(cwd, "not-a-current-session", projectId, home);
  expect(first.historical).toHaveLength(20);
  const firstBatch = buildSessionLearningBatch(`historical:${projectId}`, first.historical, home);
  expect(firstBatch?.sessionCount).toBe(20);
  markSessionLearningBatch(`historical:${projectId}`, firstBatch!, home);

  const second = collectSessionLearningInputs(cwd, "not-a-current-session", projectId, home);
  expect(second.historical).toHaveLength(5);
  const secondBatch = buildSessionLearningBatch(`historical:${projectId}`, second.historical, home);
  expect(secondBatch?.sessionCount).toBe(5);
  markSessionLearningBatch(`historical:${projectId}`, secondBatch!, home);

  expect(collectSessionLearningInputs(cwd, "not-a-current-session", projectId, home).historical).toEqual([]);
});
