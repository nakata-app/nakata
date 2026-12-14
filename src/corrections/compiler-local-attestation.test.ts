import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { CorrectionCompiler, CorrectionInputError } from "./compiler.ts";
import { attestRuntimeContext } from "./internal.ts";
import { readCorrectionState } from "./store.ts";

function gitFixture(): { cwd: string; home: string; close: () => void } {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "taste-local-attestation-"));
  const cwd = join(root, "repo");
  const home = join(root, "home");
  const run = (args: string[]) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(" ")} failed`);
  };
  const init = spawnSync("git", ["init", cwd], { encoding: "utf8" });
  if (init.status !== 0) throw new Error(init.stderr || "git init failed");
  writeFileSync(join(cwd, "README.md"), "fixture\n");
  run(["add", "README.md"]);
  run(["-c", "user.name=Svelka Test", "-c", "user.email=test@example.invalid", "commit", "-m", "seed"]);
  return { cwd, home, close: () => rmSync(root, { recursive: true, force: true }) };
}

describe("local correction runtime attestation binding", () => {
  test("trusted runtime metadata must match the observed session and project", () => {
    const fixture = gitFixture();
    try {
      const attested = attestRuntimeContext({ cwd: fixture.cwd, sessionId: "session-a" });
      const compiler = new CorrectionCompiler({ home: fixture.home, ...attested });

      compiler.observe({
        sessionId: "session-a",
        source: "verified_behavior",
        ontology: "preference",
        scope: "personal",
        topic: "verification",
        statement: "Keep verification concise.",
        verified: true,
        outcome: "accepted",
      });

      expect(() => compiler.observe({
        sessionId: "session-b",
        source: "verified_behavior",
        ontology: "preference",
        scope: "personal",
        topic: "workflow",
        statement: "Keep commits reviewable.",
        verified: true,
        outcome: "accepted",
      })).toThrow(CorrectionInputError);

      expect(() => compiler.observe({
        sessionId: "session-a",
        projectId: "0".repeat(64),
        source: "explicit_correction",
        ontology: "preference",
        scope: "project",
        topic: "workflow",
        statement: "Keep repository changes focused.",
        verified: true,
        outcome: "accepted",
      })).toThrow(CorrectionInputError);

      expect(readCorrectionState({ home: fixture.home }).candidates).toHaveLength(1);
    } finally {
      fixture.close();
    }
  });

  test("shape-compatible forged attestation objects are rejected", () => {
    const fixture = gitFixture();
    try {
      const attested = attestRuntimeContext({ cwd: fixture.cwd, sessionId: "session-a" });
      const compiler = new CorrectionCompiler({
        home: fixture.home,
        projectAttestation: { ...attested.projectAttestation },
        sessionAttestation: { ...attested.sessionAttestation },
      });
      expect(() => compiler.observe({
        sessionId: "session-a",
        source: "verified_behavior",
        ontology: "preference",
        scope: "personal",
        topic: "verification",
        statement: "Keep evidence explicit.",
        verified: true,
        outcome: "accepted",
      })).toThrow(CorrectionInputError);
      expect(readCorrectionState({ home: fixture.home }).candidates).toHaveLength(0);
    } finally {
      fixture.close();
    }
  });
});
