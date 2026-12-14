import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildProjectLearningBatch } from "./project-learning.ts";

test("git taste learning excludes secret directories and Terraform state hunks", () => {
  const home = mkdtempSync(join(tmpdir(), "taste-private-paths-"));
  const privateFiles = [
    "infra/secrets/prod.yaml",
    "ops/.credentials/cloud.json",
    "infra/terraform.tfstate",
    "infra/terraform.tfstate.backup",
    "config/application_default_credentials.json",
  ];
  const privatePayloads = [
    "opaque-secret-directory-value",
    "opaque-credentials-directory-value",
    "opaque-terraform-state-value",
    "opaque-terraform-backup-value",
    "opaque-application-default-value",
  ];
  const diff: string[] = [];
  for (let index = 0; index < privateFiles.length; index += 1) {
    const file = privateFiles[index]!;
    diff.push(
      `diff --git a/${file} b/${file}`,
      `--- a/${file}`,
      `+++ b/${file}`,
      "@@ -0,0 +1 @@",
      `+{\"value\":\"${privatePayloads[index]}\"}`,
    );
  }
  diff.push(
    "diff --git a/src/safe.ts b/src/safe.ts",
    "--- a/src/safe.ts",
    "+++ b/src/safe.ts",
    "@@ -0,0 +1 @@",
    "+export const safePreferenceSignal = true",
  );

  const batch = buildProjectLearningBatch("private-path-project", [{
    sha: "private-path-sha",
    subject: "update infrastructure and safe adapter",
    files: [...privateFiles, "src/safe.ts"],
    diff: diff.join("\n"),
  }], { home });

  expect(batch?.text).toContain("export const safePreferenceSignal = true");
  expect(batch?.text).toContain("files: src/safe.ts");
  for (const value of [...privateFiles, ...privatePayloads]) expect(batch?.text).not.toContain(value);
});
