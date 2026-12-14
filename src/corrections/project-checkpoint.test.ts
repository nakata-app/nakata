import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildProjectLearningBatch, markProjectLearningBatch, type ProjectHistoryCommit } from "./project-learning.ts";

function commit(id: string, text: string): ProjectHistoryCommit {
  return {
    sha: id.repeat(40).slice(0, 40),
    subject: `reviewable change ${id}`,
    files: [`src/${id}.ts`],
    diff: `+${text}`,
  };
}

describe("project learning checkpoints", () => {
  test("sliding git windows process only newly seen commits", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-project-sliding-"));
    const projectId = "project-sliding";
    const old = [commit("b", "verify b"), commit("a", "verify a")];
    const first = buildProjectLearningBatch(projectId, old, { home })!;
    expect(first.commitCount).toBe(2);
    markProjectLearningBatch(projectId, first, home);

    const shifted = [commit("c", "verify c"), ...old];
    const next = buildProjectLearningBatch(projectId, shifted, { home })!;
    expect(next.commitCount).toBe(1);
    expect(next.text).toContain("src/c.ts");
    expect(next.text).not.toContain("src/b.ts");
    expect(next.text).not.toContain("src/a.ts");
  });

  test("diff-budget overflow remains eligible for later batches", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-project-overflow-"));
    const projectId = "project-overflow";
    const commits = [
      commit("c", "c".repeat(700)),
      commit("b", "b".repeat(700)),
      commit("a", "a".repeat(700)),
    ];

    const first = buildProjectLearningBatch(projectId, commits, { home, maxDiffChars: 1_200 })!;
    expect(first.commitCount).toBe(1);
    expect(first.text.length).toBeLessThanOrEqual(1_200);
    markProjectLearningBatch(projectId, first, home);

    const second = buildProjectLearningBatch(projectId, commits, { home, maxDiffChars: 1_200 })!;
    expect(second.commitCount).toBe(1);
    expect(second.text).not.toBe(first.text);
    markProjectLearningBatch(projectId, second, home);

    const third = buildProjectLearningBatch(projectId, commits, { home, maxDiffChars: 1_200 })!;
    expect(third.commitCount).toBe(1);
    markProjectLearningBatch(projectId, third, home);
    expect(buildProjectLearningBatch(projectId, commits, { home, maxDiffChars: 1_200 })).toBeNull();
  });

  test("checkpointed first twelve commits do not starve later commits", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-project-window-backlog-"));
    const projectId = "project-window-backlog";
    const commits = Array.from({ length: 15 }, (_, index) => {
      const id = (index + 1).toString(16).padStart(2, "0");
      return commit(id, `small preference-bearing change ${index + 1}`);
    });

    const first = buildProjectLearningBatch(projectId, commits, { home })!;
    expect(first.commitCount).toBe(12);
    expect(first.text).toContain("small preference-bearing change 12");
    expect(first.text).not.toContain("small preference-bearing change 13");
    markProjectLearningBatch(projectId, first, home);

    const second = buildProjectLearningBatch(projectId, commits, { home })!;
    expect(second.commitCount).toBe(3);
    expect(second.text).toContain("small preference-bearing change 13");
    expect(second.text).toContain("small preference-bearing change 15");
    markProjectLearningBatch(projectId, second, home);

    expect(buildProjectLearningBatch(projectId, commits, { home })).toBeNull();
  });

  test("non-finite batch options fall back to bounded defaults", () => {
    const home = mkdtempSync(join(tmpdir(), "taste-project-options-"));
    const batch = buildProjectLearningBatch("project-options", [commit("a", "safe change")], {
      home,
      maxCommits: Number.NaN,
      maxFilesPerCommit: Number.POSITIVE_INFINITY,
      maxDiffChars: Number.NaN,
    });
    expect(batch?.commitCount).toBe(1);
  });
});
