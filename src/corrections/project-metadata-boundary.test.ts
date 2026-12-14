import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildProjectLearningBatch } from "./project-learning.ts";

test("git metadata checks full secret shapes before display truncation", () => {
  const home = mkdtempSync(join(tmpdir(), "taste-project-metadata-boundary-"));
  const secret = `sk-proj-${"x".repeat(32)}`;
  const subject = `${"s".repeat(154)}${secret}`;
  const file = `src/${"f".repeat(150)}${secret}.ts`;

  const batch = buildProjectLearningBatch("project-metadata-boundary", [{
    sha: "a".repeat(40),
    subject,
    files: [file],
    diff: "+export const safeSignal = true",
  }], { home });

  expect(batch?.text).toContain("[secret-bearing subject omitted]");
  expect(batch?.text).toContain("[secret-bearing file omitted]");
  expect(batch?.text).not.toContain("sk-proj-");
  expect(batch?.text).not.toContain(secret);
  expect(batch?.text).toContain("export const safeSignal = true");
});
