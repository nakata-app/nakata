import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildProjectLearningBatch } from "./project-learning.ts";

describe("project history noise", () => {
 test("drops merge and generated-only commits", () => {
  const home = mkdtempSync(join(tmpdir(), "taste-"));
  const batch = buildProjectLearningBatch("p", [
   { sha: "m", subject: "Merge branch main", files: ["src/a.ts"], diff: "+x" },
   { sha: "g", subject: "build", files: ["dist/app.js", "package-lock.json"], diff: "+generated" },
   { sha: "r", subject: "prefer adapter boundary", files: ["src/a.ts"], diff: "+const adapter = true" },
  ], { home });
  expect(batch?.commitCount).toBe(1);
  expect(batch?.text).toContain("prefer adapter boundary");
  expect(batch?.text).not.toContain("generated");
 });
 test("drops common generated binary and minified-only commits", () => {
  const home = mkdtempSync(join(tmpdir(), "taste-"));
  const batch = buildProjectLearningBatch("p-noise", [
   { sha: "a", subject: "generated types", files: ["src/client.generated.ts"], diff: "+generated client" },
   { sha: "b", subject: "bundle", files: ["public/app.min.mjs", "assets/font.woff2"], diff: "+minified" },
   { sha: "c", subject: "database fixture", files: ["fixtures/cache.sqlite"], diff: "+binary" },
   { sha: "d", subject: "real source", files: ["src/adapter.ts"], diff: "+export const adapter = true" },
  ], { home });
  expect(batch?.commitCount).toBe(1);
  expect(batch?.text).toContain("real source");
  expect(batch?.text).not.toMatch(/generated client|minified|binary/);
 });
});
