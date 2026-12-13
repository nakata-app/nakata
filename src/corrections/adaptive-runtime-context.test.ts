import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adaptiveRuntimeCwd } from "./adaptive-runtime-context.ts";
import { correctionRuntimeContextAsync } from "./observer.ts";

function initRepository(): string {
  const cwd = mkdtempSync(join(tmpdir(), "taste-runtime-context-"));
  const init = spawnSync("git", ["init", "-q"], { cwd, encoding: "utf8" });
  if (init.status !== 0) throw init.error ?? new Error(init.stderr || "git init failed");
  const commit = spawnSync(
    "git",
    ["-c", "user.name=Svelka Test", "-c", "user.email=svelka@example.invalid", "commit", "--allow-empty", "-qm", "init"],
    { cwd, encoding: "utf8" },
  );
  if (commit.status !== 0) throw commit.error ?? new Error(commit.stderr || "git commit failed");
  return cwd;
}

describe("adaptive trusted runtime context bridge", () => {
  test("runtime attestation records canonical cwd only for the matching session/project pair", async () => {
    const cwd = initRepository();
    const sessionId = "runtime-session";
    const runtime = await correctionRuntimeContextAsync(cwd, sessionId);

    expect(runtime.projectId).not.toBe("");
    expect(adaptiveRuntimeCwd(sessionId, runtime.projectId)).toBe(realpathSync(cwd));
    expect(adaptiveRuntimeCwd(sessionId, "different-project")).toBeUndefined();
    expect(adaptiveRuntimeCwd("different-session", runtime.projectId)).toBeUndefined();
  });
});
