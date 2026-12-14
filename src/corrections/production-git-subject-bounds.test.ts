import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectProjectHistory } from "./production-context-learning.ts";

function git(cwd: string, args: string[]): void {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw result.error ?? new Error(result.stderr || `git ${args.join(" ")} failed`);
}

test("oversized commit subjects cannot starve discovery or leak truncated secret metadata", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "taste-git-subject-bound-"));
  git(cwd, ["init", "-q"]);
  git(cwd, ["config", "user.name", "Svelka Test"]);
  git(cwd, ["config", "user.email", "svelka@example.invalid"]);

  const tracked = join(cwd, "history.txt");
  writeFileSync(tracked, "first\n");
  git(cwd, ["add", "history.txt"]);
  git(cwd, ["commit", "-qm", "normal-subject"]);

  writeFileSync(tracked, "second\n");
  const messageFile = join(cwd, "huge-message.txt");
  // Put a credential label across the old 160-column boundary, then make the
  // subject large enough to overflow Node's historical git stdout buffer.
  writeFileSync(messageFile, `${"S".repeat(150)} token=${"x".repeat(600_000)}\n`);
  git(cwd, ["add", "history.txt"]);
  git(cwd, ["commit", "-q", "-F", messageFile]);

  const commits = await collectProjectHistory(cwd, 2);
  expect(commits).toHaveLength(2);
  expect(commits[0]?.subject).toBe("[oversized subject omitted]");
  expect(commits[0]?.subject).not.toContain("token=");
  expect(commits[1]?.subject).toBe("normal-subject");
});
