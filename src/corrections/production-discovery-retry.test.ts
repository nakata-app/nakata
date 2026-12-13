import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LLMProvider } from "../provider/provider.ts";
import { projectDir } from "../session/store.ts";
import { setAdaptiveLearningEnabled } from "./adaptive-settings.ts";
import { learnProductionTasteContext } from "./production-context-learning.ts";

test("failed session inference retries the same rotating discovery window", async () => {
  const home = mkdtempSync(join(tmpdir(), "taste-discovery-retry-home-"));
  const cwd = mkdtempSync(join(tmpdir(), "taste-discovery-retry-project-"));
  const dir = projectDir(cwd, home);
  mkdirSync(dir, { recursive: true });
  const baseTime = Date.now() - 200_000;

  for (let index = 1; index <= 101; index += 1) {
    const id = randomUUID();
    const path = join(dir, `${id}.jsonl`);
    writeFileSync(path, `${JSON.stringify({
      type: "user",
      content: `Prefer deterministic verification and reviewable changes from retry session ${index}.`,
      timestamp: new Date(baseTime + index * 1_000).toISOString(),
    })}\n`);
    const stamp = new Date(baseTime + index * 1_000);
    utimesSync(path, stamp, stamp);
  }
  setAdaptiveLearningEnabled(true, home);

  const attemptedBatches: string[] = [];
  const provider: LLMProvider = {
    type: "custom",
    model: "test-model",
    async *complete() {},
    async completeSync(request) {
      if (request.systemPrompt.includes("source historical_session")) {
        const content = request.messages[0]?.content;
        attemptedBatches.push(typeof content === "string" ? content : JSON.stringify(content));
        throw new Error("synthetic historical learner failure");
      }
      return "[]";
    },
    async healthCheck() { return true; },
    async listModels() { return ["test-model"]; },
  };

  const input = {
    home,
    provider,
    sessionId: "current-session",
    projectId: "retry-project",
    cwd,
    timeoutMs: 1_000,
  };
  await learnProductionTasteContext(input);
  await learnProductionTasteContext(input);

  expect(attemptedBatches).toHaveLength(2);
  expect(attemptedBatches[1]).toBe(attemptedBatches[0]);
});
