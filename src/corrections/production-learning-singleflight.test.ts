import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LLMProvider } from "../provider/provider.ts";
import { setAdaptiveLearningEnabled } from "./adaptive-settings.ts";
import { correctionRuntimeContextAsync } from "./observer.ts";
import { learnProductionTasteTurn } from "./production-learning.ts";

function git(cwd: string, args: string[]): void {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw result.error ?? new Error(result.stderr || `git ${args.join(" ")} failed`);
}

function projectFixture(prefix: string) {
  const home = mkdtempSync(join(tmpdir(), `${prefix}-home-`));
  const cwd = mkdtempSync(join(tmpdir(), `${prefix}-project-`));
  git(cwd, ["init", "-q"]);
  writeFileSync(join(cwd, "a.ts"), "export const value = 1;\n");
  git(cwd, ["add", "a.ts"]);
  git(cwd, ["-c", "user.name=Svelka Test", "-c", "user.email=svelka@example.invalid", "commit", "-qm", "small verified change"]);
  setAdaptiveLearningEnabled(true, home);
  return { home, cwd };
}

function gatedProvider() {
  let liveCalls = 0;
  let gitCalls = 0;
  let releaseGit!: () => void;
  const gitGate = new Promise<void>((resolve) => { releaseGit = resolve; });
  const provider: LLMProvider = {
    type: "custom",
    model: "test-model",
    async *complete() {},
    async completeSync(request) {
      if (request.systemPrompt.includes("source live_conversation")) {
        liveCalls += 1;
        return "[]";
      }
      if (request.systemPrompt.includes("source git_history")) {
        gitCalls += 1;
        await gitGate;
        return "[]";
      }
      return "[]";
    },
    async healthCheck() { return true; },
    async listModels() { return ["test-model"]; },
  };
  return {
    provider,
    releaseGit: () => releaseGit(),
    liveCalls: () => liveCalls,
    gitCalls: () => gitCalls,
  };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !predicate(); i++) await Bun.sleep(1);
}

test("concurrent successful turns in one session share one project context flight", async () => {
  const { home, cwd } = projectFixture("taste-singleflight");
  const sessionId = "singleflight-session";
  const runtime = await correctionRuntimeContextAsync(cwd, sessionId);
  expect(runtime.projectId).not.toBe("");
  const gate = gatedProvider();

  const first = learnProductionTasteTurn({
    home, provider: gate.provider, sessionId, projectId: runtime.projectId,
    userText: "Please keep implementation changes small and verify them before completion.",
  });
  await waitFor(() => gate.gitCalls() === 1);
  expect(gate.gitCalls()).toBe(1);

  const second = learnProductionTasteTurn({
    home, provider: gate.provider, sessionId, projectId: runtime.projectId,
    userText: "Please keep the next implementation change reviewable and verify it before completion.",
  });
  await Bun.sleep(5);
  expect(gate.gitCalls()).toBe(1);

  gate.releaseGit();
  await Promise.all([first, second]);
  expect(gate.gitCalls()).toBe(1);
  expect(gate.liveCalls()).toBe(2);
});

test("different sessions in one project do not share a context flight", async () => {
  const { home, cwd } = projectFixture("taste-cross-session-flight");
  const firstSession = "singleflight-session-a";
  const secondSession = "singleflight-session-b";
  const firstRuntime = await correctionRuntimeContextAsync(cwd, firstSession);
  const secondRuntime = await correctionRuntimeContextAsync(cwd, secondSession);
  expect(firstRuntime.projectId).not.toBe("");
  expect(secondRuntime.projectId).toBe(firstRuntime.projectId);
  const gate = gatedProvider();

  const first = learnProductionTasteTurn({
    home, provider: gate.provider, sessionId: firstSession, projectId: firstRuntime.projectId,
    userText: "Please keep implementation changes small and verify them before completion.",
  });
  await waitFor(() => gate.gitCalls() === 1);
  expect(gate.gitCalls()).toBe(1);

  const second = learnProductionTasteTurn({
    home, provider: gate.provider, sessionId: secondSession, projectId: secondRuntime.projectId,
    userText: "Please keep this session's changes reviewable and verified before completion.",
  });
  try {
    await waitFor(() => gate.gitCalls() === 2);
    expect(gate.gitCalls()).toBe(2);
  } finally {
    gate.releaseGit();
    await Promise.allSettled([first, second]);
  }
  expect(gate.liveCalls()).toBe(2);
});
