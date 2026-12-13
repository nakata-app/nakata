import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectProjectHistory } from "./production-context-learning.ts";

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw result.error ?? new Error(result.stderr || `git ${args.join(" ")} failed`);
  return result.stdout;
}

test("an oversized recent diff does not hide older git history", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "taste-git-overflow-project-"));
  git(cwd, ["init", "-q"]);
  git(cwd, ["config", "user.name", "Svelka Test"]);
  git(cwd, ["config", "user.email", "svelka@example.invalid"]);

  writeFileSync(join(cwd, "small.ts"), "export const small = true;\n");
  git(cwd, ["add", "small.ts"]);
  git(cwd, ["commit", "-qm", "small-change"]);

  // One intentionally huge added line makes `git show` exceed the collector's
  // 512 KiB stdout cap without creating a huge filename list. The collector must
  // fail closed on diff contents while still preserving metadata and continuing
  // to the older commit instead of returning an empty snapshot forever.
  writeFileSync(join(cwd, "huge.txt"), `${"x".repeat(700_000)}\n`);
  git(cwd, ["add", "huge.txt"]);
  git(cwd, ["commit", "-qm", "oversized-change"]);

  const commits = await collectProjectHistory(cwd, 2);
  expect(commits.map((commit) => commit.subject)).toEqual(["oversized-change", "small-change"]);
  expect(commits[0]?.files).toEqual(["huge.txt"]);
  expect(commits[0]?.diff).toBe("");
  expect(commits[1]?.diff).toContain("export const small = true");
});
