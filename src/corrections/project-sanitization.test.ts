import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildProjectLearningBatch } from "./project-learning.ts";

describe("project sanitization", () => {
 test("removes credential lines and binary-only files", () => {
  const home = mkdtempSync(join(tmpdir(), "taste-"));
  const batch = buildProjectLearningBatch("p", [{ sha: "a", subject: "change adapter", files: ["src/a.ts", "image.png"], diff: "+Authorization: Bearer abc\n+password = secret\n+DATABASE_URL=postgres://private.example/db\n+const adapter=true" }], { home });
  expect(batch?.text).toContain("adapter=true");
  expect(batch?.text).not.toMatch(/Bearer abc|password = secret|private\.example|image\.png/);
 });
 test("drops shaped secrets even without an assignment keyword", () => {
  const home = mkdtempSync(join(tmpdir(), "taste-"));
  const secret = "sk-proj-abcdefghijklmnopqrstuvwxyz123456";
  const jwt = "eyJabcdefghij.abcdefghijk.abcdefghijk";
  const batch = buildProjectLearningBatch("p", [{ sha: "b", subject: `rotate ${secret}`, files: ["src/auth.ts"], diff: `+${secret}\n+${jwt}\n+const safe = true` }], { home });
  expect(batch?.text).toContain("const safe = true");
  expect(batch?.text).toContain("[secret-bearing subject omitted]");
  expect(batch?.text).not.toContain(secret);
  expect(batch?.text).not.toContain(jwt);
 });
 test("redacts multiline private-key blocks before per-line filtering", () => {
  const home = mkdtempSync(join(tmpdir(), "taste-"));
  const privateKeyBody = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKgwggSk";
  const diff = [
   "+-----BEGIN PRIVATE KEY-----",
   `+${privateKeyBody}`,
   "+c2Vjb25kLWZha2Uta2V5LWJvZHktbGluZQ==",
   "+-----END PRIVATE KEY-----",
   "+const safeAfterKey = true",
  ].join("\n");
  const batch = buildProjectLearningBatch("p", [{ sha: "c", subject: "update local credentials", files: ["src/config.ts"], diff }], { home });
  expect(batch?.text).toContain("const safeAfterKey = true");
  expect(batch?.text).not.toContain("BEGIN PRIVATE KEY");
  expect(batch?.text).not.toContain("END PRIVATE KEY");
  expect(batch?.text).not.toContain(privateKeyBody);
  expect(batch?.text).not.toContain("c2Vjb25kLWZha2Uta2V5LWJvZHktbGluZQ==");
 });
 test("strips private and noisy file hunks from mixed commits", () => {
  const home = mkdtempSync(join(tmpdir(), "taste-"));
  const diff = [
   "diff --git a/.env.production b/.env.production",
   "--- a/.env.production",
   "+++ b/.env.production",
   "@@ -0,0 +1 @@",
   "+CUSTOM_SESSION_CREDENTIAL=this-format-is-not-in-secret-guard",
   "diff --git a/package-lock.json b/package-lock.json",
   "--- a/package-lock.json",
   "+++ b/package-lock.json",
   "@@ -1 +1 @@",
   "+lockfile-noise-that-should-not-reach-the-learner",
   "diff --git a/src/adapter.ts b/src/adapter.ts",
   "--- a/src/adapter.ts",
   "+++ b/src/adapter.ts",
   "@@ -1 +1 @@",
   "+export const adapter = true",
  ].join("\n");
  const batch = buildProjectLearningBatch("mixed", [{ sha: "d", subject: "update adapter and local config", files: [".env.production", "package-lock.json", "src/adapter.ts"], diff }], { home });
  expect(batch?.text).toContain("export const adapter = true");
  expect(batch?.text).toContain("files: src/adapter.ts");
  expect(batch?.text).not.toContain("CUSTOM_SESSION_CREDENTIAL");
  expect(batch?.text).not.toContain("this-format-is-not-in-secret-guard");
  expect(batch?.text).not.toContain("lockfile-noise-that-should-not-reach-the-learner");
  expect(batch?.text).not.toContain(".env.production");
  expect(batch?.text).not.toContain("package-lock.json");
 });
 test("strips conventional secret config hunks even when values use unknown shapes", () => {
  const home = mkdtempSync(join(tmpdir(), "taste-private-files-"));
  const privateFiles = [
   ".envrc",
   ".git-credentials",
   "config/secrets.yaml",
   "infra/prod.auto.tfvars.json",
   ".docker/config.json",
   ".kube/config",
  ];
  const privatePayloads = [
   "opaque-envrc-value",
   "opaque-git-credential-value",
   "opaque-yaml-value",
   "opaque-tfvars-value",
   "opaque-docker-auth-value",
   "opaque-kube-token-value",
  ];
  const diff: string[] = [];
  for (let i = 0; i < privateFiles.length; i++) {
   const file = privateFiles[i]!;
   diff.push(
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    "@@ -0,0 +1 @@",
    `+${privatePayloads[i]}`,
   );
  }
  diff.push(
   "diff --git a/src/safe.ts b/src/safe.ts",
   "--- a/src/safe.ts",
   "+++ b/src/safe.ts",
   "@@ -0,0 +1 @@",
   "+export const safePreferenceSignal = true",
  );
  const batch = buildProjectLearningBatch("private-files", [{
   sha: "private-files-sha",
   subject: "update local config and adapter",
   files: [...privateFiles, "src/safe.ts"],
   diff: diff.join("\n"),
  }], { home });

  expect(batch?.text).toContain("export const safePreferenceSignal = true");
  expect(batch?.text).toContain("files: src/safe.ts");
  for (const value of [...privateFiles, ...privatePayloads]) expect(batch?.text).not.toContain(value);
 });
 test("does not keep a noisy prefix-sibling hunk for an allowed file", () => {
  const home = mkdtempSync(join(tmpdir(), "taste-prefix-hunk-"));
  const diff = [
   "diff --git a/src/config.ts.map b/src/config.ts.map",
   "--- a/src/config.ts.map",
   "+++ b/src/config.ts.map",
   "@@ -1 +1 @@",
   "+source-map-private-payload",
   "diff --git a/src/config.ts b/src/config.ts",
   "--- a/src/config.ts",
   "+++ b/src/config.ts",
   "@@ -1 +1 @@",
   "+export const safeConfig = true",
  ].join("\n");
  const batch = buildProjectLearningBatch("prefix", [{ sha: "e", subject: "update config", files: ["src/config.ts.map", "src/config.ts"], diff }], { home });
  expect(batch?.text).toContain("export const safeConfig = true");
  expect(batch?.text).not.toContain("source-map-private-payload");
  expect(batch?.text).not.toContain("src/config.ts.map");
 });
});
