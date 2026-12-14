import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LLMProvider } from "../provider/provider.ts";
import { appendMessage, createSession } from "../session/store.ts";
import { setAdaptiveLearningEnabled } from "./adaptive-settings.ts";
import { correctionRuntimeContextAsync } from "./observer.ts";
import { buildProjectLearningBatch, markProjectLearningBatch } from "./project-learning.ts";
import { collectProjectHistory, collectSessionLearningInputs } from "./production-context-learning.ts";
import { learnProductionTasteTurn } from "./production-learning.ts";

function provider(sync: LLMProvider["completeSync"]): LLMProvider {
  return {
    type: "custom",
    model: "test",
    async *complete() {},
    completeSync: sync,
    async healthCheck() { return true; },
    async listModels() { return ["test"]; },
  };
}

// Fixture repos must not run the developer's global hooks (core.hooksPath):
// on this machine a global lefthook launcher made every commit ~0.8s, which
// under full-suite load pushed these cases past their timeout.
const HERMETIC_GIT_ENV = { ...process.env, GIT_CONFIG_PARAMETERS: "'core.hooksPath=/dev/null'" };

function git(cwd: string, args: string[]): void {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: HERMETIC_GIT_ENV });
  if (result.status !== 0) throw result.error ?? new Error(result.stderr || `git ${args.join(" ")} failed`);
}

function initGit(cwd: string, message = "initial verification"): void {
  git(cwd, ["init", "-q"]);
  writeFileSync(join(cwd, "README.md"), `${message}\n`);
  git(cwd, ["add", "README.md"]);
  git(cwd, ["-c", "user.name=Svelka Test", "-c", "user.email=svelka@example.invalid", "commit", "-qm", message]);
}

function gitFixture(): string {
  const cwd = mkdtempSync(join(tmpdir(), "taste-context-git-"));
  git(cwd, ["init", "-q"]);
  mkdirSync(join(cwd, "src"));
  writeFileSync(join(cwd, "src", "a.ts"), "export const value = 1;\n");
  git(cwd, ["add", "src/a.ts"]);
  git(cwd, ["-c", "user.name=Svelka Test", "-c", "user.email=svelka@example.invalid", "commit", "-qm", "initial verification"]);
  writeFileSync(join(cwd, "src", "a.ts"), "export const value = 2;\n");
  git(cwd, ["add", "src/a.ts"]);
  git(cwd, ["-c", "user.name=Svelka Test", "-c", "user.email=svelka@example.invalid", "commit", "-qm", "tighten verification"]);
  return cwd;
}

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "taste-context-home-"));
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "taste-context-project-")));
  initGit(cwd);

  const historical = createSession(cwd, home);
  appendMessage(historical, { type: "system", content: "SYSTEM SHOULD NEVER LEARN" });
  appendMessage(historical, { type: "assistant", content: "ASSISTANT SHOULD NEVER LEARN" });
  appendMessage(historical, { type: "user", content: "Please keep verification commands concise and deterministic." });
  appendMessage(historical, { type: "tool_result", toolCallId: "t", toolName: "shell", content: "TOOL SHOULD NEVER LEARN" });

  const imported = createSession(cwd, home);
  appendMessage(imported, { type: "user", content: "Prefer small focused commits for imported projects." }, { importedFrom: "claude", externalSessionId: "external-1" });
  appendMessage(imported, { type: "assistant", content: "IMPORTED ASSISTANT SHOULD NEVER LEARN" }, { importedFrom: "claude", externalSessionId: "external-1" });
  appendMessage(imported, { type: "user", content: "Later live text must not be relabeled as imported." });

  return { home, cwd, historical, imported };
}

describe("production adaptive context learning", () => {
  test("git history collection returns a bounded complete snapshot", async () => {
    const cwd = gitFixture();
    const commits = await collectProjectHistory(cwd, 1);
    expect(commits).toHaveLength(1);
    expect(commits[0]?.subject).toBe("tighten verification");
    expect(commits[0]?.files).toContain("src/a.ts");
    expect(commits[0]?.diff).toContain("export const value = 2");
  });

  test("git history collection skips checkpointed commits before diff collection", async () => {
    const home = mkdtempSync(join(tmpdir(), "taste-context-git-cursor-"));
    const cwd = gitFixture();
    const projectId = "project-git-cursor";
    const commits = await collectProjectHistory(cwd, 2);
    expect(commits).toHaveLength(2);
    const batch = buildProjectLearningBatch(projectId, commits, { home });
    expect(batch?.commitCount).toBe(2);
    markProjectLearningBatch(projectId, batch!, home);

    const afterCheckpoint = await collectProjectHistory(cwd, 2, { projectId, home });
    expect(afterCheckpoint).toEqual([]);
  });

  test("git backlog advances past a fully checkpointed recent window", async () => {
    const home = mkdtempSync(join(tmpdir(), "taste-context-git-backlog-home-"));
    const cwd = mkdtempSync(join(tmpdir(), "taste-context-git-backlog-project-"));
    git(cwd, ["init", "-q"]);
    const file = join(cwd, "history.txt");
    for (let index = 0; index < 11; index += 1) {
      writeFileSync(file, `history ${index}\n`);
      git(cwd, ["add", "history.txt"]);
      git(cwd, ["-c", "user.name=Svelka Test", "-c", "user.email=svelka@example.invalid", "commit", "-qm", `history ${index}`]);
    }
    const projectId = "project-git-backlog";
    const recentTen = await collectProjectHistory(cwd, 10);
    expect(recentTen).toHaveLength(10);
    const batch = buildProjectLearningBatch(projectId, recentTen, { home, maxCommits: 12 });
    expect(batch?.commitCount).toBe(10);
    markProjectLearningBatch(projectId, batch!, home);

    const older = await collectProjectHistory(cwd, 1, { projectId, home });
    expect(older).toHaveLength(1);
    expect(older[0]?.subject).toBe("history 0");
  }, 15_000);

  test("pre-aborted context discovery skips git and session collection", async () => {
    const controller = new AbortController();
    controller.abort(new Error("cancel adaptive discovery"));

    const gitCwd = gitFixture();
    const commits = await collectProjectHistory(gitCwd, 1, {
      projectId: "project-aborted",
      signal: controller.signal,
    });
    expect(commits).toEqual([]);

    const { home, cwd, imported } = fixture();
    expect(collectSessionLearningInputs(cwd, imported.id, "project-1", home, controller.signal)).toEqual({
      historical: [],
      imported: [],
    });
  });

  test("historical/imported collection keeps only correctly sourced user text", () => {
    const { home, cwd, historical, imported } = fixture();
    const inputs = collectSessionLearningInputs(cwd, imported.id, "project-1", home);

    expect(inputs.historical).toHaveLength(1);
    expect(inputs.historical[0]?.id).toBe(historical.id);
    expect(inputs.historical[0]?.text).toContain("verification commands concise");
    expect(inputs.historical[0]?.text).not.toContain("SYSTEM SHOULD NEVER LEARN");
    expect(inputs.historical[0]?.text).not.toContain("ASSISTANT SHOULD NEVER LEARN");
    expect(inputs.historical[0]?.text).not.toContain("TOOL SHOULD NEVER LEARN");

    expect(inputs.imported).toHaveLength(1);
    expect(inputs.imported[0]?.id).toBe("claude:external-1");
    expect(inputs.imported[0]?.text).toContain("small focused commits");
    expect(inputs.imported[0]?.text).not.toContain("IMPORTED ASSISTANT SHOULD NEVER LEARN");
    expect(inputs.imported[0]?.text).not.toContain("Later live text");
  });

  test("rotates bounded discovery past 100 recent sessions", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-context-rotation-home-"));
    const cwd = mkdtempSync(join(tmpdir(), "taste-context-rotation-project-"));
    const sessions = Array.from({ length: 101 }, (_, index) => {
      const session = createSession(cwd, home);
      appendMessage(session, { type: "user", content: `Persistent historical preference signal ${index}.` });
      return session;
    });
    const oldest = sessions[0]!;

    const first = collectSessionLearningInputs(cwd, "not-a-local-session", "project-rotation", home);
    expect(first.historical.some((input) => input.id === oldest.id)).toBe(false);

    const second = collectSessionLearningInputs(cwd, "not-a-local-session", "project-rotation", home);
    expect(second.historical.some((input) => input.id === oldest.id)).toBe(true);
  });

  test("production facade resolves attested cwd and invokes historical/imported runtimes", async () => {
    const { home, cwd, imported } = fixture();
    setAdaptiveLearningEnabled(true, home);
    const runtime = await correctionRuntimeContextAsync(cwd, imported.id);
    expect(runtime.projectId).not.toBe("");
    const sources: string[] = [];

    await learnProductionTasteTurn({
      home,
      provider: provider(async (request) => {
        const match = request.systemPrompt.match(/source (live_conversation|git_history|historical_session|imported_session)/);
        if (match?.[1]) sources.push(match[1]);
        return "[]";
      }),
      sessionId: imported.id,
      projectId: runtime.projectId,
      userText: "Please verify every material change before reporting it as complete in future work.",
    });

    expect(sources).toContain("live_conversation");
    expect(sources).toContain("git_history");
    expect(sources).toContain("historical_session");
    expect(sources).toContain("imported_session");
  });

  test("trusted project mismatch prevents cross-project context learning", async () => {
    const { home, cwd, imported } = fixture();
    setAdaptiveLearningEnabled(true, home);
    const runtime = await correctionRuntimeContextAsync(cwd, imported.id);
    const sources: string[] = [];

    await learnProductionTasteTurn({
      home,
      provider: provider(async (request) => {
        const match = request.systemPrompt.match(/source (live_conversation|git_history|historical_session|imported_session)/);
        if (match?.[1]) sources.push(match[1]);
        return "[]";
      }),
      sessionId: imported.id,
      projectId: `${runtime.projectId}-different`,
      userText: "Please verify every material change before reporting it as complete in future work.",
    });

    expect(sources).toEqual(["live_conversation"]);
  });

  test("remembered cwd is re-attested before project context learning", async () => {
    const home = mkdtempSync(join(tmpdir(), "taste-context-stale-home-"));
    const cwd = gitFixture();
    const sessionId = "stale-runtime-session";
    setAdaptiveLearningEnabled(true, home);
    const original = await correctionRuntimeContextAsync(cwd, sessionId);
    expect(original.projectId).not.toBe("");

    // Replace only Git identity at the same cwd with a separate git-common-dir.
    // The path is unchanged, but project attestation must no longer match.
    rmSync(join(cwd, ".git"), { recursive: true, force: true });
    const replacementGit = mkdtempSync(join(tmpdir(), "taste-context-replacement-git-"));
    git(cwd, ["init", "-q", `--separate-git-dir=${replacementGit}`]);
    writeFileSync(join(cwd, "replacement.txt"), "replacement project\n");
    git(cwd, ["add", "replacement.txt"]);
    git(cwd, ["-c", "user.name=Svelka Test", "-c", "user.email=svelka@example.invalid", "commit", "-qm", "replacement project"]);

    const replacement = await correctionRuntimeContextAsync(cwd, "replacement-session");
    expect(replacement.projectId).not.toBe(original.projectId);
    const sources: string[] = [];
    await learnProductionTasteTurn({
      home,
      provider: provider(async (request) => {
        const match = request.systemPrompt.match(/source (live_conversation|git_history|historical_session|imported_session)/);
        if (match?.[1]) sources.push(match[1]);
        return "[]";
      }),
      sessionId,
      projectId: original.projectId,
      userText: "Please keep future implementation changes small, reviewable, and verified before completion.",
    });

    expect(sources).toEqual(["live_conversation"]);
  });
});
