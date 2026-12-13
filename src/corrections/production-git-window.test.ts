import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildProjectLearningBatch, markProjectLearningBatch } from "./project-learning.ts";
import { collectProjectHistory } from "./production-context-learning.ts";

// Fixture repos must not run the developer's global hooks (core.hooksPath);
// see production-context-learning.test.ts for the measured cost.
const HERMETIC_GIT_ENV = { ...process.env, GIT_CONFIG_PARAMETERS: "'core.hooksPath=/dev/null'" };

function git(cwd: string, args: string[]): void {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: HERMETIC_GIT_ENV });
  if (result.status !== 0) throw result.error ?? new Error(result.stderr || `git ${args.join(" ")} failed`);
}

function historyFixture(): string {
  const cwd = mkdtempSync(join(tmpdir(), "taste-git-window-"));
  git(cwd, ["init", "-q"]);
  git(cwd, ["config", "user.name", "Svelka Test"]);
  git(cwd, ["config", "user.email", "svelka@example.invalid"]);
  mkdirSync(join(cwd, "src"));
  for (let index = 1; index <= 4; index++) {
    writeFileSync(join(cwd, "src", "a.ts"), `export const value = ${index};\n`);
    git(cwd, ["add", "src/a.ts"]);
    git(cwd, ["commit", "-qm", `change-${index}`]);
  }
  return cwd;
}

describe("production git discovery window", () => {
  test("checkpointed newest commits do not hide older unprocessed commits", async () => {
    const home = mkdtempSync(join(tmpdir(), "taste-git-window-home-"));
    const cwd = historyFixture();
    const projectId = "project-window";

    const newest = await collectProjectHistory(cwd, 2);
    expect(newest.map((commit) => commit.subject)).toEqual(["change-4", "change-3"]);
    const firstBatch = buildProjectLearningBatch(projectId, newest, { home, maxCommits: 2 })!;
    markProjectLearningBatch(projectId, firstBatch, home);

    const next = await collectProjectHistory(cwd, 2, { projectId, home });
    expect(next.map((commit) => commit.subject)).toEqual(["change-2", "change-1"]);
  });
});
