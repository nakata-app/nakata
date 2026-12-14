import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LLMProvider } from "../provider/provider.ts";
import { learnProductionTasteTurn } from "./production-learning.ts";
import { setAdaptiveLearningEnabled } from "./adaptive-settings.ts";

function provider(sync: LLMProvider["completeSync"]): LLMProvider {
  return {
    type: "custom", model: "test",
    async *complete() {},
    completeSync: sync,
    async healthCheck() { return true; },
    async listModels() { return ["test"]; },
  };
}

describe("production taste facade", () => {
  test("disabled learning never calls provider", async () => {
    const home = mkdtempSync(join(tmpdir(), "taste-")); let called = false;
    setAdaptiveLearningEnabled(false, home);
    await learnProductionTasteTurn({ home, provider: provider(async () => { called = true; return "[]"; }), sessionId: "s", userText: "Please verify changes before claiming completion in future work." });
    expect(called).toBe(false);
  });
  test("trivial user turns do not trigger any adaptive provider call", async () => {
    const home = mkdtempSync(join(tmpdir(), "taste-trivial-"));
    setAdaptiveLearningEnabled(true, home);
    let calls = 0;
    await learnProductionTasteTurn({
      home,
      provider: provider(async () => { calls += 1; return "[]"; }),
      sessionId: "s",
      projectId: "project-a",
      cwd: "/definitely/not/a/trusted/project",
      userText: "thanks",
    });
    expect(calls).toBe(0);
  });
  test("learner/provider failure never escapes", async () => {
    await expect(learnProductionTasteTurn({ provider: provider(async () => { throw new Error("offline"); }), sessionId: "s", userText: "Please verify changes before claiming completion in future work." })).resolves.toBeUndefined();
  });
  test("routes background learning through the configured small-fast model", async () => {
    const home = mkdtempSync(join(tmpdir(), "taste-"));
    setAdaptiveLearningEnabled(true, home);
    const previous = process.env.SVELKA_SMALL_FAST_MODEL;
    process.env.SVELKA_SMALL_FAST_MODEL = "utility-model";
    let seenModel: string | undefined;
    try {
      await learnProductionTasteTurn({
        home,
        provider: provider(async (request) => { seenModel = request.model; return "[]"; }),
        model: "primary-model",
        sessionId: "s",
        userText: "Please verify changes before claiming completion in future work.",
      });
      expect(seenModel).toBe("utility-model");
    } finally {
      if (previous === undefined) delete process.env.SVELKA_SMALL_FAST_MODEL;
      else process.env.SVELKA_SMALL_FAST_MODEL = previous;
    }
  });
});
