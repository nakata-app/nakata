import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildProjectLearningBatch, markProjectLearningBatch } from "./project-learning.ts";
import { collectProjectHistory } from "./production-context-learning.ts";

const cleanupRoots: string[] = [];
afterEach(() => {
  for (const root of cleanupRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw result.error ?? new Error(result.stderr || `git ${args.join(" ")} failed`);
  return result.stdout;
}

function createHistory(count: number) {
  const home = mkdtempSync(join(tmpdir(), "taste-git-fairness-home-"));
  const cwd = mkdtempSync(join(tmpdir(), "taste-git-fairness-project-"));
  cleanupRoots.push(home, cwd);
  const projectId = "project-git-fairness";
  const file = join(cwd, "history.txt");
  git(cwd, ["init", "-q"]);
  git(cwd, ["config", "user.name", "Svelka Test"]);
  git(cwd, ["config", "user.email", "svelka@example.invalid"]);
  for (let index = 1; index <= count; index += 1) {
    writeFileSync(file, `history ${index}\n`);
    git(cwd, ["add", "history.txt"]);
    git(cwd, ["commit", "-qm", `history-${index}`]);
  }
  return { home, cwd, projectId, file };
}

function checkpointNewest(cwd: string, home: string, projectId: string, count: number): void {
  const recentShas = git(cwd, ["log", "--format=%H", `-n${count}`]).trim().split("\n").filter(Boolean);
  expect(recentShas).toHaveLength(count);
  const checkpointBatch = buildProjectLearningBatch(projectId, recentShas.map((sha, index) => ({
    sha,
    subject: `checkpoint-${index}`,
    files: ["history.txt"],
    diff: `+checkpoint ${index}`,
  })), { home, maxCommits: count });
  expect(checkpointBatch?.commitCount).toBe(count);
  markProjectLearningBatch(projectId, checkpointBatch!, home);
}

test("fresh git activity cannot permanently starve older history backlog", async () => {
  const { home, cwd, projectId, file } = createHistory(22);
  checkpointNewest(cwd, home, projectId, 20);

  writeFileSync(file, "fresh activity\n");
  git(cwd, ["add", "history.txt"]);
  git(cwd, ["commit", "-qm", "fresh-activity"]);

  const next = await collectProjectHistory(cwd, 2, { projectId, home });
  expect(next.map((commit) => commit.subject)).toEqual(["fresh-activity", "history-2"]);
}, 30_000);

test("a batch saturated by fresh commits still reserves backlog progress", async () => {
  const { home, cwd, projectId, file } = createHistory(22);
  checkpointNewest(cwd, home, projectId, 20);

  writeFileSync(file, "fresh activity one\n");
  git(cwd, ["add", "history.txt"]);
  git(cwd, ["commit", "-qm", "fresh-activity-1"]);
  writeFileSync(file, "fresh activity two\n");
  git(cwd, ["add", "history.txt"]);
  git(cwd, ["commit", "-qm", "fresh-activity-2"]);

  const next = await collectProjectHistory(cwd, 2, { projectId, home });
  expect(next.map((commit) => commit.subject)).toEqual(["fresh-activity-2", "history-2"]);
}, 30_000);
